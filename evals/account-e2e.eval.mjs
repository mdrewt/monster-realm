// G22 — the account/claim end-to-end gate (live flow only).
//
// G22 (AUTH-39..60, ADR-0182): the guest-to-account claim is the one flow in
// this repo where a silent regression costs a player their save. The native-host
// suite (accounts_tests.rs) executes the reducers against an in-memory host; it
// cannot observe what actually breaks in production: a real JWT, minted by a real
// issuer, verified by a real SpacetimeDB host, provisioning a real account row,
// a real re-key moving a real monster from one Identity to another, and the
// deletion cascade / export over live SQL — including transactional rollback,
// which the in-memory host does not model. This eval stands that stack up on
// ephemeral ports and asserts it.
//
//   hasCli            -> RUN, fail loud on any step
//   !hasCli && CI     -> FAIL LOUD (the CI toolchain install regressed)
//   !hasCli && !CI    -> note-skip, pass:true
//
// The live flow's decisions are PURE functions over data (checkMilestones over
// the driver's NDJSON, checkSqlTruth / checkCascadeTruth over parsed SQL rows);
// the rig moves bytes.
//
// SAFETY RULES OBSERVED IN THIS FILE:
//   - literal regexes only; matching prefers indexOf/split/includes (semgrep
//     detect-non-literal-regexp is remote-only).
//   - no scheme literal anywhere, INCLUDING in comments. Every URL is assembled
//     from parts.
//   - any credential-shaped fixture value uses the INTERNAL_SECRET_ prefix
//     allowlisted in .gitleaks.toml.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, webcrypto as wc } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
// CHECKER-IMPORT REUSE: the `spacetime sql --format json` envelope
// decoder already exists, is exported, main-guarded, and adversarially
// teeth-tested by evals/playtest-report.eval.mjs (DRIVER-1/2 + malformed-envelope
// cases) — S9 reuses it rather than reimplementing a second JSON-table parser.
import { localHostLogin } from '../scripts/local-host-login.mjs';
import { decodeSqlJson } from '../scripts/playtest-report.mjs';

// ---------------------------------------------------------------------------
// Contract constants — every one of these is a VALUE PIN against a committed
// source location, not a paraphrase.
// ---------------------------------------------------------------------------

// accounts.rs:61 — the shared reject reason for a malformed, never-existed OR
// already-consumed code. AUTH-35's no-oracle property IS this string being the
// same in both cases, which is exactly what N2/N3 assert.
export const ERR_INVALID_CODE = 'invalid or already-used code';
// accounts.rs — the exact committed declaration of the local dev issuer, the
// first of the dev login issuers a test build and a dev-enforcing build trust.
// The scheme is assembled so this file carries no contiguous scheme token.
const ISSUER_DECL_PREFIX = 'const LOCAL_DEV_ISSUER: &str = "';
export const ISSUER_NEEDLE = `${ISSUER_DECL_PREFIX}http:${'//'}localhost:4455";`;
// accounts.rs — the hosted dev issuer and the production placeholder, which
// the release check requires absent and present respectively.
export const HOSTED_DEV_ISSUER = `https:${'//'}auth.monster-realm.spookyowltech.com`;
export const PRODUCTION_LOGIN_ISSUER = `https:${'//'}auth.monster-realm.invalid/`;
// accounts.rs — the one error `join_game` answers a caller it does not entitle.
export const ERR_OWNERSHIP_REQUIRED_E2E = 'ownership required';
// accounts.rs — what the connect reducer answers a listed issuer's token minted for another audience.
const ERR_UNRECOGNIZED_AUDIENCE_E2E = 'unrecognized audience';
// The databases the enforcing side is proved on, beside DB_NAME on the same host.
const ENFORCING_DB_NAME = 'mr-acct-e2e-enforcing';
const OFFICIAL_DB_NAME = 'mr-acct-e2e-official';
const NO_FEATURE_DB_NAME = 'mr-acct-e2e-no-feature';
// accounts.rs:50.
export const AUDIENCE_NEEDLE = 'pub(crate) const ALLOWED_AUDIENCE: &[&str] = &["monster-realm"];';

const DB_NAME = 'mr-acct-e2e';
// Deliberately NOT the committed 'monster-realm' audience: patching it to a
// distinct value makes patchAllowedAudience LOAD-BEARING. If the patcher ever
// silently no-ops, the minted tokens carry an audience the module rejects, no
// account is provisioned, and A-applied fails loud. N4 (the throw) and this
// coupling are the anti-vacuity spine of the whole live phase.
const E2E_CLIENT_ID = 'mr-acct-e2e-client';
// A DISTINCT audience for the E control token — minted with the correct issuer
// but this `aud`, which is never what ALLOWED_AUDIENCE is patched to, so
// audience_allowed rejects it (D18/CRITICAL-2 single-client gate).
const WRONG_AUDIENCE = 'mr-acct-e2e-wrong-aud';
// Cargo.toml:6 [workspace] members, copied wholesale so every `path = "../x"`
// dependency still resolves inside the temp workspace with zero manifest surgery.
const WORKSPACE_MEMBERS = [
  'game-core',
  'client-wasm',
  'server-module',
  'sim-harness',
  'evals/release-overflow-teeth',
  'desktop/shell-core',
  'desktop/shell-core-wasm',
];
const WORKSPACE_ROOT_FILES = ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'];
// Directories outside the members that the root Cargo.toml names: its [patch.crates-io]
// paths point at the vendored SpacetimeDB crates.
const WORKSPACE_NON_MEMBER_DIRS = ['vendor'];

const HEX = '0123456789abcdef';

// ===========================================================================
// M22-S9 — post-integration verification constants. Every expected
// VALUE below is tied byte-for-byte to its source-of-record by the Rust test
// m22s9_e2e_patch_needles_and_constants / m22s9_e2e_manifest_transcription_
// matches_manifest in server-module/src/accounts_tests.rs — never re-derive or
// "fix" one here without that test going red first.
// ===========================================================================

// game-core/src/accounts/deletion.rs — the FULL declaration lines, so the
// patchers can never hit the HONESTY-NOTE comment that repeats the bare value
// (red-team CRITICAL-4: a bare-literal needle patches the comment and leaves
// the real constant at 7 days, which reads as a 120 s terminal-poll hang).
export const GRACE_NEEDLE = 'pub const DELETION_GRACE_MS_DEFAULT: i64 = 604_800_000;';
export const CHUNK_NEEDLE = 'pub const EXPORT_CHUNK_ROWS: u32 = 500;';
// The e2e-compressed values. 15 s makes the real one-shot reaper
// fire inside CI (spike-measured +15.002 s); 2 (not 1) is the chunk boundary
// that distinguishes an honored chunks(K) from one-chunk-per-row.
export const E2E_GRACE_MS = 15_000;
export const E2E_CHUNK_ROWS = 2;

// accounts.rs REJECT_ALREADY_DELETED — the PRV1-4 distinct terminal error.
export const ERR_ALREADY_DELETED_E2E = 'this account has already been permanently deleted';
// privacy.rs — request_data_export's pending-deletion reject. Pinned EXACTLY
// (red-team HIGH-6): the same reducer has a cooldown reject 60 s wide that the
// S9 flow sits inside, so a loose "any Err" here would pass even if a reorder
// made the cooldown fire before the deletion gate.
export const ERR_EXPORT_PENDING_DELETION_E2E = 'export_reject_pending_deletion';
// game-core tombstone sentinels (S1), spelled once each.
export const TOMBSTONE_AUTH_ISSUER_E2E = 'account-deleted-tombstone';
export const TOMBSTONE_DISPLAY_NAME_E2E = '(deleted account)';
export const TOMBSTONE_IDENTITY_HEX_E2E =
  '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

// THE 61-entry data-lifecycle transcription (schema.rs DATA_LIFECYCLE_MANIFEST
// + the S6 typespace walk's identity-column names), one biome-stable string:
// the tables this rig seeds and follows through the cascade and the export. It
// leaves out the world's access, name and list tables,
// `world_check_budget`, and `recheck_schedule` (a seeded row there would have
// the module send a real request).
// entries sorted by table, `table:Policy[(parent)]:col1+col2:1|0`, '|'-joined.
// Erase/Anonymize entries MUST carry >=1 column (red-team CRITICAL-1: a
// zero-column entry is an UNATTEMPTED table, invisible to the vacuity list).
export const M22S9_MANIFEST_TRANSCRIPTION =
  'account:Anonymize:claimed_from+identity:1|account_deletion_reaper_schedule:NotOwned::0|battle:Anonymize:opponent_identity+player_identity:1|battle_challenge:Erase:challenger+target:1|battle_challenge_reaper_schedule:ViaJoin(battle_challenge)::0|battle_clock:Erase:player:0|battle_deploy:Erase:owner:0|battle_event:ViaJoin(battle)::0|battle_gc_sched:ViaJoin(battle)::0|battle_queue:Erase:owner:0|battle_secret:ViaJoin(battle)::0|battle_summary:Anonymize:opponent_identity+player_identity:1|battle_summary_reaper_schedule:NotOwned::0|battle_tactical:ViaJoin(battle)::0|battle_unit:Erase:owner:0|battle_wild_unit:ViaJoin(battle)::0|character:ViaJoin(player)::1|config:NotOwned::0|encounter:NotOwned::0|evolution_path:NotOwned::0|export_bundle:Erase:owner_identity:0|export_bundle_reaper_schedule:NotOwned::0|guest_claim:NotOwned::0|guest_claim_reaper_schedule:NotOwned::0|heal_cooldown:Erase:owner_identity:1|heal_location_row:NotOwned::0|inventory:Erase:owner_identity:1|item_row:NotOwned::0|last_position:Erase:owner_identity:0|leaderboard_top:Anonymize:identity:0|monster:Erase:owner_identity:1|monster_pub:Erase:owner_identity:1|move_intent:ViaJoin(player)::0|movement_tick_schedule:NotOwned::0|mr_heartbeat_schedule:NotOwned::0|npc:NotOwned::0|pending_evolution_notice:Erase:owner_identity:0|player:Anonymize:identity:1|player_conversation:Erase:owner_identity:1|player_dialogue_state:Erase:owner_identity:1|player_formation:Erase:owner_identity:1|player_handle:Erase:owner_identity:1|player_quest:Erase:owner_identity:1|player_session:Erase:identity:0|player_wallet:Erase:owner_identity:1|playtest_event:Erase:identity:1|playtest_reaper_schedule:NotOwned::0|profile:Anonymize:identity:1|shop_item_row:NotOwned::0|shop_row:NotOwned::0|skill_row:NotOwned::0|species_row:NotOwned::0|tactical_advance_sched:ViaJoin(battle)::0|tactical_deadline_sched:ViaJoin(battle)::0|trade_session:Erase:opener+partner:0|trade_session_reaper_schedule:ViaJoin(trade_session)::0|trade_session_snapshot:ViaJoin(trade_session)::0|type_relation_row:NotOwned::0|world_account:Erase:identity:1|world_move:Erase:identity:1|zone_def:NotOwned::0';

// Tables that may legitimately hold ZERO A-scoped rows at the pre-cascade
// snapshot, each with its measured reason. HARD-CAPPED (red-team MEDIUM-8): the
// cap moves only for a table no reducer writes (which no scenario can give a
// row); any other owned table that newly reads zero rows is a seeding
// regression, fixed in the scenario and never by an allowlist entry.
// The list holds three tables, whose rows are swept or consumed before the
// snapshot: `battle_queue`, `battle_deploy` and `tactical_advance_sched`.
// Every other owned table is written ORGANICALLY by the S9 scenario and must
// carry rows: A's first `join_game` mints A's `player_handle` row, grants the
// starter kit and writes A's `player_dialogue_state` row (the starter marker
// `sys:starter_claimed`) beside its `inventory` stacks and `player_wallet` row
// (both reseeded below); A's one-monster party meets a pack of one on the grass (Active
// with auto-deploy, its unit waiting under the 300 s PvE window:
// `battle_tactical`, `battle_unit`, `battle_clock`, `tactical_deadline_sched`
// stand at the snapshot); battle1 — deployed by both sides to Active, then
// FORFEITED by D's disconnect (settle_pvp_battle: rating, profile rows) —
// finishes, arming its 24 h `battle_gc_sched` row and writing `battle_event`
// (its BattleEnd) and `player_formation` (A's deploy_units upsert); and A's
// face-to-face trade session with D (S9-trade-open: open_trade_session +
// set_trade_offer) stands as one `trade_session` row, one
// `trade_session_snapshot` row (the offered monster) and one
// `trade_session_reaper_schedule` row.
export const S9_VACUITY_ALLOWLIST = [
  [
    'battle_queue',
    'a READY row lives only between a pre-queue and the unit`s own turn; the S9 wild battle waits on A`s live turn and nothing pre-queues, so no row stands at the snapshot',
  ],
  [
    'battle_deploy',
    'PvP staging rows only (a wild deploy materialises directly): battle1`s two rows are swept by finish at battle1`s forfeit settle, before the snapshot',
  ],
  [
    'tactical_advance_sched',
    'ScheduleAt is not DML-expressible, and the row is consumed by its own zero-delay fire inside the chain, so no snapshot can observe one',
  ],
];
export const S9_VACUITY_ALLOWLIST_CAP = 3;
// Erase-policy identity columns that are `Option<Identity>` (a sum type): the
// snapshot counts them by battle reachability, never by an identity WHERE.
export const S9_OPTION_IDENTITY_COLS = [['battle_unit', 'owner']];
// Independent seeded-rows floor: >500 playtest_event rows plus the rest of the
// loaded account. A run that seeded nothing cannot reach this sum.
export const S9_SEEDED_FLOOR = 520;

// The S9 driver milestone roster (strict: exact set, this order, all ok:true,
// no unknown S9- steps, no duplicates — red-team HIGH-5).
export const S9_MILESTONES = [
  'S9-D-join',
  'S9-A-join',
  'S9-challenge1',
  'S9-accept1',
  'S9-battle1-live',
  'S9-battle1-terminal',
  'S9-D-rejoin',
  'S9-presence-ready',
  'S9-evolve-notice',
  'S9-trade-open',
  'S9-challenge2-pending',
  'S9-wild-live',
  'S9-seed-ready',
  'S9-export-chunks',
  'S9-delete',
  'S9-export-reject',
  'S9-cancel',
  'S9-cancel-done',
  'S9-redelete',
  'S9-redelete-done',
  'S9-terminal-seen',
  'S9-late-cancel',
  'S9-late-export',
  'S9-cascade-done',
  'S9-D-still-active',
  'S9-done',
];

// ===========================================================================
// PURE FUNCTIONS — the live flow's decisions, expressed over data.
// ===========================================================================

// --- module patching (N4) --------------------------------------------------

/**
 * Replace the committed fail-closed issuer with the stub's. THROWS when the
 * expected token is absent — a silent no-op patch would publish an unpatched module, in which no JWT is ever accepted,
 * and every "no account was provisioned" assertion in the negative controls
 * would be vacuously true. This throw is N4.
 */
export function patchAllowedIssuers(src, issuerUrl) {
  if (typeof src !== 'string' || src.indexOf(ISSUER_NEEDLE) === -1) {
    throw new Error(
      'patchAllowedIssuers: the committed LOCAL_DEV_ISSUER line is absent from the source — ' +
        'refusing to publish an unpatched module (a no-op patch makes every negative control ' +
        'vacuously true). Expected token: ' +
        ISSUER_NEEDLE,
    );
  }
  if (!issuerUrl.endsWith('/')) {
    throw new Error('patchAllowedIssuers: issuer must end with a slash (issuer_allowed is exact)');
  }
  return src.replace(ISSUER_NEEDLE, `${ISSUER_DECL_PREFIX}${issuerUrl}";`);
}

/**
 * Replace the committed audience with the e2e client id. Same throw contract:
 * a no-op here would leave the module accepting the committed audience, and the
 * patch would stop being load-bearing.
 */
export function patchAllowedAudience(src, clientId) {
  if (typeof src !== 'string' || src.indexOf(AUDIENCE_NEEDLE) === -1) {
    throw new Error(
      'patchAllowedAudience: the committed ALLOWED_AUDIENCE line is absent from the source — ' +
        'refusing to publish an unpatched module. Expected line: ' +
        AUDIENCE_NEEDLE,
    );
  }
  const replacement = AUDIENCE_NEEDLE.replace('"monster-realm"', '"' + clientId + '"');
  return src.replace(AUDIENCE_NEEDLE, replacement);
}

/**
 * M22-S9 shared patcher core: replace `needle` with `replacement`
 * in `src`, throwing on ZERO occurrences (a silent no-op publishes a module
 * whose reaper fires in 7 days — the run reads as a 120 s terminal-poll hang)
 * AND on MORE THAN ONE (a decoy match could leave the real declaration
 * unpatched while the byte-diff guard stays satisfied — first-hit anchors are
 * forgeable). `label` names the failing patcher in the throw.
 */
export function patchSoleNeedle(src, needle, replacement, label) {
  if (typeof src !== 'string' || src.indexOf(needle) === -1) {
    throw new Error(
      label +
        ': the committed declaration is absent from the source — refusing to build an ' +
        'unpatched module (a no-op patch here waits out the real 7-day grace). Expected: ' +
        needle,
    );
  }
  if (src.indexOf(needle) !== src.lastIndexOf(needle)) {
    throw new Error(
      label +
        ': the declaration needle matches MORE THAN ONCE — a decoy occurrence could absorb ' +
        'the patch while the real constant stays live. Needle: ' +
        needle,
    );
  }
  return src.replace(needle, replacement);
}

/** Compress the deletion grace window in the tmpdir module copy (never the
 *  shipped tree) so the real one-shot reaper fires inside the e2e. */
export function patchDeletionGrace(src, graceMs) {
  if (!Number.isInteger(graceMs) || graceMs <= 0) {
    throw new Error('patchDeletionGrace: graceMs must be a positive integer, got ' + graceMs);
  }
  return patchSoleNeedle(
    src,
    GRACE_NEEDLE,
    'pub const DELETION_GRACE_MS_DEFAULT: i64 = ' + graceMs + ';',
    'patchDeletionGrace',
  );
}

/** Compress the export sub-chunk boundary in the tmpdir module copy so a
 *  3-row table forces a [2,1] multi-chunk split (chunks(K) vs one-per-row). */
export function patchExportChunkRows(src, rows) {
  if (!Number.isInteger(rows) || rows <= 0) {
    throw new Error('patchExportChunkRows: rows must be a positive integer, got ' + rows);
  }
  return patchSoleNeedle(
    src,
    CHUNK_NEEDLE,
    'pub const EXPORT_CHUNK_ROWS: u32 = ' + rows + ';',
    'patchExportChunkRows',
  );
}

// --- the build profile and the ownership refusals --------------------------

const PROFILE_SINGLE_KEYS = ['profile', 'enforces_ownership', 'dev_reducers'];

/**
 * Parse the `mr_build_profile` section text: `key=value` lines, each ending in
 * a newline. `profile`, `enforces_ownership` and `dev_reducers` appear exactly
 * once (the two flags `true` or `false`); `login_issuer` any number of times,
 * in order. An unknown key, a missing or repeated single key, a line without
 * `=`, or text that does not end in a newline is not ok.
 * Returns { ok, reason, profile, enforcesOwnership, devReducers, loginIssuers }.
 */
export function parseBuildProfile(text) {
  const fail = (reason) => ({
    ok: false,
    reason: '[acs6/profile] ' + reason,
    profile: null,
    enforcesOwnership: null,
    devReducers: null,
    loginIssuers: [],
  });
  if (typeof text !== 'string' || text === '') return fail('the profile section is empty');
  if (!text.endsWith('\n')) return fail('the profile section does not end with a newline');
  const single = new Map();
  const loginIssuers = [];
  for (const line of text.slice(0, -1).split('\n')) {
    const eq = line.indexOf('=');
    if (eq <= 0) return fail('a line that is not key=value: ' + JSON.stringify(line));
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (key === 'login_issuer') {
      if (value === '') return fail('an empty login_issuer line');
      loginIssuers.push(value);
      continue;
    }
    if (!PROFILE_SINGLE_KEYS.includes(key)) return fail('an unknown key: ' + JSON.stringify(key));
    if (single.has(key)) return fail('a repeated key: ' + key);
    single.set(key, value);
  }
  for (const key of PROFILE_SINGLE_KEYS) {
    if (!single.has(key)) return fail('a missing key: ' + key);
  }
  const flag = (key) => {
    const v = single.get(key);
    if (v === 'true') return true;
    if (v === 'false') return false;
    return null;
  };
  const enforcesOwnership = flag('enforces_ownership');
  const devReducers = flag('dev_reducers');
  if (enforcesOwnership === null || devReducers === null) {
    return fail('a flag that is neither true nor false: ' + JSON.stringify(text));
  }
  return {
    ok: true,
    reason: 'parsed',
    profile: single.get('profile'),
    enforcesOwnership,
    devReducers,
    loginIssuers,
  };
}

/**
 * The release check over a parsed profile: the name is `want` (`official` or
 * `world`), it enforces ownership, it carries no dev reducers, it trusts none
 * of `devIssuers`, and its login issuers are exactly `[productionIssuer]` for
 * `official` and none for `world`. Returns { ok, reason }.
 */
export function checkReleaseProfile(parsed, { want, devIssuers, productionIssuer } = {}) {
  const fail = (reason) => ({ ok: false, reason: '[acs6/release] ' + reason });
  if (!parsed || parsed.ok !== true) {
    return fail('the profile did not parse: ' + (parsed ? parsed.reason : 'nothing'));
  }
  if (want !== 'official' && want !== 'world') {
    return fail('not a release profile: ' + JSON.stringify(want));
  }
  if (want === 'official' && (typeof productionIssuer !== 'string' || productionIssuer === '')) {
    return fail('no production issuer to check an official build against');
  }
  if (parsed.profile !== want) {
    return fail('profile=' + parsed.profile + ' where ' + want + ' was built');
  }
  if (parsed.enforcesOwnership !== true) return fail('the build does not enforce ownership');
  if (parsed.devReducers !== false) return fail('the build carries the dev reducers');
  const issuers = Array.isArray(parsed.loginIssuers) ? parsed.loginIssuers : [];
  const dev = (Array.isArray(devIssuers) ? devIssuers : []).filter((i) => issuers.includes(i));
  if (dev.length > 0) return fail('the build trusts a dev issuer: ' + JSON.stringify(dev));
  const expected = want === 'official' ? [productionIssuer] : [];
  if (issuers.length !== expected.length || issuers.some((i, n) => i !== expected[n])) {
    return fail(
      'login issuers ' + JSON.stringify(issuers) + ' where ' + JSON.stringify(expected) + ' belong',
    );
  }
  return {
    ok: true,
    reason: 'profile ' + want + ' enforces, no dev reducers, login issuers ' + issuers.length,
  };
}

/**
 * A parsed profile against the one a build was made for: ok only when it
 * parsed and `profile`, `enforcesOwnership`, `devReducers` and the whole
 * ordered `loginIssuers` list all equal `want`'s. The reason names the first
 * field that differs, with both values. Returns { ok, reason }.
 */
export function checkArtefactProfile(parsed, want) {
  const w = want || {};
  if (!parsed || parsed.ok !== true) {
    return {
      ok: false,
      reason: 'the profile did not parse: ' + (parsed ? parsed.reason : 'nothing'),
    };
  }
  for (const field of ['profile', 'enforcesOwnership', 'devReducers']) {
    if (parsed[field] !== w[field]) {
      return {
        ok: false,
        reason:
          field +
          ' is ' +
          JSON.stringify(parsed[field]) +
          ' where ' +
          JSON.stringify(w[field]) +
          ' was built',
      };
    }
  }
  const got = Array.isArray(parsed.loginIssuers) ? parsed.loginIssuers : null;
  const exp = Array.isArray(w.loginIssuers) ? w.loginIssuers : null;
  if (
    got === null ||
    exp === null ||
    got.length !== exp.length ||
    got.some((issuer, n) => issuer !== exp[n])
  ) {
    return {
      ok: false,
      reason:
        'loginIssuers is ' + JSON.stringify(got) + ' where ' + JSON.stringify(exp) + ' was built',
    };
  }
  return { ok: true, reason: 'profile ' + w.profile + ' matches the build' };
}

/**
 * The last stdout line of `just release-module <want>`:
 * `release-module: <want> <64 lowercase hex> <absolute path>`.
 * Returns { ok, reason, sha256, path }.
 */
export function parseReleaseLine(stdout, want) {
  const fail = (reason) => ({
    ok: false,
    reason: '[acs6/release-line] ' + reason,
    sha256: null,
    path: null,
  });
  const lines = String(stdout == null ? '' : stdout)
    .split('\n')
    .filter((l) => l.trim() !== '');
  if (lines.length === 0) return fail('release-module printed nothing');
  const last = lines[lines.length - 1];
  const head = 'release-module: ' + want + ' ';
  if (!last.startsWith(head))
    return fail('the last line is not the release line: ' + JSON.stringify(last));
  const rest = last.slice(head.length);
  const space = rest.indexOf(' ');
  const sha256 = space === -1 ? '' : rest.slice(0, space);
  const file = space === -1 ? '' : rest.slice(space + 1);
  if (sha256.length !== 64 || [...sha256].some((c) => HEX.indexOf(c) === -1)) {
    return fail('not a lowercase SHA-256: ' + JSON.stringify(sha256));
  }
  if (!path.isAbsolute(file)) return fail('not an absolute path: ' + JSON.stringify(file));
  return { ok: true, reason: 'release line', sha256, path: file };
}

/**
 * The enforcing side over the recorded HTTP calls of `join_game` (status and
 * whole body) and the row counts read around them.
 *   input.expectedError: the one refusal text;
 *   input.enforcing: { anon, noClaim, otherClaim, entitled } calls and
 *     { countsBefore, countsAfter } of { monster, player_handle };
 *   input.official: { anon, entitled } calls and counts of
 *     { monster, player_handle, account }.
 * Every refusal is 530 with exactly the error as its body; nothing is written
 * on the dev-enforcing database before the entitled call, which is 200 with an
 * empty body and leaves exactly one starter monster and one handle; the
 * official database refuses both and holds none of the three rows.
 * Returns { ok, reason, detail }.
 */
export function checkOwnershipRefusals(input) {
  const fail = (reason) => ({ ok: false, reason: '[acs6/refusals] ' + reason, detail: '' });
  const err = input ? input.expectedError : undefined;
  if (typeof err !== 'string' || err === '') return fail('no expected error text');
  const e = (input && input.enforcing) || {};
  const o = (input && input.official) || {};
  const refused = (r) => !!r && r.status === 530 && r.body === err;
  for (const [label, r] of [
    ['dev-enforcing, anonymous', e.anon],
    ['dev-enforcing, no mr_ent', e.noClaim],
    ['dev-enforcing, another entitlement', e.otherClaim],
    ['official, anonymous', o.anon],
    ['official, an entitled dev-issuer token', o.entitled],
  ]) {
    if (!refused(r)) {
      return fail(label + ': expected 530 ' + JSON.stringify(err) + ', got ' + JSON.stringify(r));
    }
  }
  const counts = (got, want, label) => {
    for (const [table, n] of Object.entries(want)) {
      const have = got ? got[table] : undefined;
      if (have !== n) {
        return label + ': ' + table + ' holds ' + JSON.stringify(have) + ' rows, expected ' + n;
      }
    }
    return null;
  };
  const before = counts(
    e.countsBefore,
    { monster: 0, player_handle: 0 },
    'dev-enforcing, after the refusals',
  );
  if (before) return fail(before);
  if (!e.entitled || e.entitled.status !== 200 || e.entitled.body !== '') {
    return fail(
      'dev-enforcing, entitled: expected 200 with an empty body, got ' + JSON.stringify(e.entitled),
    );
  }
  const after = counts(
    e.countsAfter,
    { monster: 1, player_handle: 1 },
    'dev-enforcing, after the entitled join',
  );
  if (after) return fail(after);
  const official = counts(o.counts, { monster: 0, player_handle: 0, account: 0 }, 'official');
  if (official) return fail(official);
  return {
    ok: true,
    reason:
      'ownership refused on both enforcing builds, the entitled join admitted on dev-enforcing',
    detail: 'anon=refused no_claim=refused other_claim=refused entitled=joined',
  };
}

/**
 * The connect reducer's audience refusal over the recorded HTTP replies (status
 * and whole body) to one token minted for another audience, and the row counts
 * read around its two requests.
 *   input.expectedError: the one refusal text;
 *   input.call, input.sql: the replies to `join_game` and to a query on a public table;
 *   input.control: the reply to the same query from a token of the listed audience;
 *   input.before, input.after: counts of { account, player }.
 * Both refusals are 403 with exactly the error as the body, the control is 200
 * with at least one row, and no count changed. `reason` names every clause that
 * failed, so one run shows which routes let the token in.
 * Returns { ok, reason, detail }.
 */
export function checkAudienceRefusals(input) {
  const { expectedError: err, call, sql, control, before, after } = input;
  const bad = (reason) => ({ ok: false, reason: '[audience/http] ' + reason, detail: '' });
  if (typeof err !== 'string' || err === '') return bad('no expected error text');
  const shown = (r) => (r ? r.status + ' ' + JSON.stringify(r.body).slice(0, 200) : 'no reply');
  const failed = [];
  for (const [label, r] of [
    ['call join_game', call],
    ['sql', sql],
  ]) {
    if (!r || r.status !== 403 || r.body !== err) {
      failed.push(label + ': got ' + shown(r) + ', expected 403 ' + JSON.stringify(err));
    }
  }
  let rows = 0;
  try {
    if (control.status === 200) rows = decodeSqlJson(control.body).length;
  } catch {
    // No reply, or a body that is not a query result: no rows, so the clause below fails.
  }
  if (rows === 0) {
    failed.push('listed audience, sql: got ' + shown(control) + ', expected 200 with a row');
  }
  const counts = [];
  for (const table of ['account', 'player']) {
    const was = before ? before[table] : undefined;
    const now = after ? after[table] : undefined;
    if (!Number.isInteger(was) || was < 0 || now !== was) {
      failed.push(table + ' rows: ' + was + ' before the two requests, ' + now + ' after');
    }
    counts.push(table + '=' + was + '->' + now);
  }
  if (failed.length > 0) return bad(failed.join('; '));
  return {
    ok: true,
    reason: 'a token minted for another audience is refused on the call and sql routes',
    detail: 'call=403 sql=403 listed_audience=200 ' + counts.join(' '),
  };
}

/**
 * The ownership tokens the pass detail begins with, in this order; the third,
 * naming the three artefacts whose own profile section was read back, only
 * when `profilesRead` is true.
 */
export function formatAcs6Tokens(parsed, sha256, refusalsDetail, profilesRead = false) {
  const head =
    'ACS6-RELEASE-VERIFIED(profile=' +
    parsed.profile +
    ' enforces_ownership=' +
    parsed.enforcesOwnership +
    ' dev_reducers=' +
    parsed.devReducers +
    ' login_issuers=' +
    parsed.loginIssuers.length +
    ' sha256=' +
    String(sha256).slice(0, 12) +
    ') ACS6-ENFORCING-VERIFIED(' +
    refusalsDetail +
    ')';
  return profilesRead === true ? head + ' ACS6-PROFILES-READ(test dev-enforcing official)' : head;
}

// --- live-phase predicates (bindings-drift B/B2/B3 pattern) ----------------

/**
 * `env` = { ci, hasCli }. Run the live flow whenever the toolchain is present,
 * in CI or locally — `ci` is deliberately NOT consulted here: a developer with
 * the toolchain installed gets the real gate, not a weaker local variant.
 * `hasCli` means the spacetime CLI, cargo and just are ALL available.
 */
export function shouldRunLive(env) {
  return !!env.hasCli;
}

/**
 * `env` = { ci, hasCli }. In CI the toolchain is installed by an explicit
 * workflow step. Its absence is not a reason to skip — it is evidence that the
 * install step regressed, and a skip would hide the whole G22 flow for as long
 * as nobody noticed.
 */
export function shouldFailLoudNoCli(env) {
  return !!env.ci && !env.hasCli;
}

// --- claim-code shape (AUTH-60 / accounts.rs is_valid_claim_code) ----------

export function isValidClaimCode(code) {
  if (typeof code !== 'string' || code.length !== 64) return false;
  for (const ch of code) if (HEX.indexOf(ch) === -1) return false;
  return true;
}

// --- identity comparison over SQL cells ------------------------------------

function normHex(s) {
  let v = String(s == null ? '' : s)
    .trim()
    .toLowerCase();
  // `spacetime sql` renders a present Option<Identity> as
  // "(some = (__identity__ = 0x<hex>))" and a bare Identity column as "0x<hex>".
  // Unwrap the wrapper to the inner hex so a stamped provenance value (the
  // `claimed_from` column) compares equal to a bare `toHexString()` identity.
  // Keyed on the wrapper marker so bare/short-hex cells are untouched. Literal
  // regex only (Semgrep detect-non-literal-regexp).
  if (v.indexOf('__identity__') !== -1) {
    const m = v.match(/0x[0-9a-f]+/);
    v = m ? m[0] : '';
  }
  return v.replace(/^0x/, '');
}

export function identityMatches(cell, hex) {
  const a = normHex(cell);
  const b = normHex(hex);
  return a !== '' && a === b;
}

// --- M22-S9 `sql --format json` cell decoders (loud on unknown shapes) ------

/** Identity cell from decodeSqlJson: ["0x.."], {"__identity__":..} or "0x..". */
export function identityCellHex(v) {
  if (typeof v === 'string') return normHex(v);
  if (Array.isArray(v) && v.length === 1) return normHex(String(v[0]));
  if (v !== null && typeof v === 'object' && v.__identity__ !== undefined) {
    return normHex(String(v.__identity__));
  }
  throw new Error('[s9/cell] unrecognized Identity cell: ' + JSON.stringify(v));
}

/** Option<i64> cell: number | {"some": n} | {"none": ..} | [0, n] | [1, ..]
 *  (the CLI renders a sum value positionally as [variantIndex, payload];
 *  Option declares `some` first, so index 0 IS some — observed live). */
export function optI64Cell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number') {
    if (v[0] === 0) return Number(v[1]);
    if (v[0] === 1) return null;
  }
  if (typeof v === 'object' && !Array.isArray(v)) {
    if (v.some !== undefined) return Number(v.some);
    if (v.none !== undefined) return null;
  }
  throw new Error('[s9/cell] unrecognized Option<i64> cell: ' + JSON.stringify(v));
}

/** Enum (unit-variant sum) cell: "tag" | {"tag": payload} | [idx, payload].
 *  The positional form carries no name, so the caller passes the declared
 *  variant-name order (from the table's own schema) to resolve it. */
export function enumTagCell(v, variants) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number') {
    if (!Array.isArray(variants) || variants[v[0]] === undefined) {
      throw new Error(
        '[s9/cell] positional enum cell ' + JSON.stringify(v) + ' with no variant table',
      );
    }
    return variants[v[0]];
  }
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const ks = Object.keys(v);
    if (ks.length === 1) return ks[0];
  }
  throw new Error('[s9/cell] unrecognized enum cell: ' + JSON.stringify(v));
}

/** Option<Identity> cell -> inner hex, or null when none/absent. */
export function optIdentityHex(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number') {
    if (v[0] === 0) return identityCellHex(v[1]);
    if (v[0] === 1) return null;
  }
  if (typeof v === 'object' && !Array.isArray(v)) {
    if (v.none !== undefined) return null;
    if (v.some !== undefined) return identityCellHex(v.some);
  }
  return identityCellHex(v);
}

/**
 * True when a cell holds something identity-shaped. Used to decide "this
 * Option<Identity> column is NULL" without depending on how the CLI renders
 * null (which has been `(none)`, `null` and empty across versions).
 */
export function looksLikeIdentity(cell) {
  const v = normHex(cell);
  if (v.length < 32) return false;
  for (const ch of v) if (HEX.indexOf(ch) === -1) return false;
  return true;
}

function looksLikeEpochMs(cell) {
  let v = String(cell == null ? '' : cell).trim();
  // Option<i64> present renders as "(some = <digits>)"; unwrap to the digits so a
  // stamped `claimed_at_ms` reads as a timestamp. `(none)` has no `some` and stays
  // rejected. Literal regex only (Semgrep detect-non-literal-regexp).
  if (v.indexOf('some') !== -1) {
    const m = v.match(/[0-9]+/);
    v = m ? m[0] : '';
  }
  if (v.length < 10) return false;
  for (const ch of v) if ('0123456789'.indexOf(ch) === -1) return false;
  return true;
}

// --- SQL output parsing -----------------------------------------------------

/**
 * Parse the CLI's table output into { columns, rows }. Separator rules, blank
 * lines and a trailing "(N rows)" footer are dropped; everything else after the
 * header is a data row. Tolerates both pipe-separated and whitespace-separated
 * renderings. The CLI also prints an UNSTABLE banner on STDERR — callers pass
 * stdout only, so it never reaches here.
 *
 * RESIDUAL (accepted): the cell split is NOT quote-aware — a `|` or whitespace
 * INSIDE a quoted TEXT cell would be mis-split. This is only a false-RED risk,
 * never a false-GREEN one, and it cannot fire here: every column this eval
 * queries (identity, claimed_from, claimed_at_ms, owner_identity, code) is hex
 * or an integer epoch, never a quoted string with embedded separators. If a
 * future query selects a TEXT column (e.g. a player name), this must gain quote
 * awareness first.
 */
export function parseSqlOutput(stdout) {
  const kept = [];
  for (const raw of String(stdout == null ? '' : stdout).split('\n')) {
    const t = raw.trim();
    if (t === '') continue;
    if (/^[-+|\s]+$/.test(t)) continue;
    if (t.startsWith('(') && t.endsWith(')')) continue;
    kept.push(t);
  }
  if (kept.length === 0) return { columns: [], rows: [] };
  const split = (line) => {
    if (line.indexOf('|') === -1) return line.split(/\s+/).filter((c) => c !== '');
    const cells = line.split('|').map((c) => c.trim());
    while (cells.length > 0 && cells[0] === '') cells.shift();
    while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
    return cells;
  };
  return { columns: split(kept[0]), rows: kept.slice(1).map(split) };
}

// --- driver milestone assertions -------------------------------------------

// The exact milestone sequence the driver must emit, in this order. Order is
// asserted, not just membership: N2 MUST precede A-complete because guard 4
// (AUTH-14, "one claim per account, ever") fires before guard 5/6 — replaying a
// code on an account that has already claimed returns "account already claimed"
// and would prove nothing about code consumption.
export const MILESTONES = [
  'A-connect',
  'A-applied',
  'B-connect',
  'B-join',
  'B-startClaim',
  'N2',
  'B-disconnect',
  'A-complete',
  'D-connect',
  'D-applied',
  'N3',
  'C-connect',
  'C-applied',
  'E-rejected',
  'done',
];

/**
 * Decide the whole live flow from the driver's NDJSON milestones.
 * `expected` = { issuer } — the stub issuer that must appear on A's account row.
 * Returns { ok, reason }.
 */
export function checkMilestones(events, expected) {
  if (!Array.isArray(events) || events.length === 0) {
    return { ok: false, reason: 'driver emitted no milestones at all' };
  }
  const seen = new Map();
  const order = [];
  for (const e of events) {
    if (e === null || typeof e !== 'object' || typeof e.step !== 'string') continue;
    if (!seen.has(e.step)) {
      seen.set(e.step, e);
      order.push(e.step);
    }
  }
  for (const step of MILESTONES) {
    const e = seen.get(step);
    if (e === undefined) return { ok: false, reason: `milestone '${step}' never arrived` };
    if (e.ok !== true) {
      const err = e.data && e.data.err ? ` — ${e.data.err}` : '';
      return { ok: false, reason: `milestone '${step}' reported failure${err}` };
    }
  }
  // Order: the observed index of each required milestone must be increasing.
  let prev = -1;
  for (const step of MILESTONES) {
    const at = order.indexOf(step);
    if (at < prev) {
      return {
        ok: false,
        reason: `milestone '${step}' arrived out of order (expected sequence: ${MILESTONES.join(' -> ')})`,
      };
    }
    prev = at;
  }

  // A milestone that arrived without its payload is a broken driver, not a
  // green run: dataOf never invents a value, it yields {} so every field check
  // below reports a concrete mismatch instead of throwing.
  const dataOf = (step) => {
    const e = seen.get(step);
    return e && e.data && typeof e.data === 'object' ? e.data : {};
  };
  // E has no identity milestone: an allowed-issuer + wrong-audience token is
  // refused at connect (AUTH-3 → client_connected Err → the host DISCONNECTS),
  // so `.onConnect` never fires and E never gets an Identity. E is asserted via
  // the E-rejected milestone below, not here.
  const aId = dataOf('A-connect').identity;
  const bId = dataOf('B-connect').identity;
  const cId = dataOf('C-connect').identity;
  const dId = dataOf('D-connect').identity;
  for (const [label, id] of [
    ['A', aId],
    ['B', bId],
    ['C', cId],
    ['D', dId],
  ]) {
    if (typeof id !== 'string' || normHex(id).length < 32) {
      return { ok: false, reason: `${label}-connect did not report an identity (${String(id)})` };
    }
  }
  if (identityMatches(aId, bId)) {
    return {
      ok: false,
      reason:
        'B connected as the SAME identity as A — the anonymous leg reused the account ' +
        'credential, so nothing about the claim was actually exercised',
    };
  }
  if (identityMatches(cId, aId) || identityMatches(cId, bId)) {
    return { ok: false, reason: 'C (wrong-issuer) reused an existing identity' };
  }
  if (identityMatches(dId, aId) || identityMatches(dId, bId) || identityMatches(dId, cId)) {
    return { ok: false, reason: 'D (second account) reused an existing identity' };
  }

  const aApplied = dataOf('A-applied');
  if (aApplied.rows !== 1) {
    return {
      ok: false,
      reason:
        `A's my_account holds ${aApplied.rows} row(s), expected exactly 1 — the JWT was ` +
        'accepted but no account was provisioned (or it was provisioned twice)',
    };
  }
  if (aApplied.issuer !== expected.issuer) {
    return {
      ok: false,
      reason: `A's account records issuer '${aApplied.issuer}', expected '${expected.issuer}'`,
    };
  }

  const dApplied = dataOf('D-applied');
  if (dApplied.rows !== 1) {
    return {
      ok: false,
      reason:
        `D's my_account holds ${dApplied.rows} row(s), expected exactly 1 — without an ` +
        'account row D cannot exercise the replay path and N3 would prove nothing',
    };
  }

  const cApplied = dataOf('C-applied');
  if (cApplied.rows !== 0) {
    return {
      ok: false,
      reason:
        `C connected with a JWT from the SECOND issuer and got ${cApplied.rows} ` +
        'my_account row(s) — the issuer allowlist is inert, which makes every positive result ' +
        'in this run meaningless (this is the N1 control)',
    };
  }

  // E: a token minted with the CORRECT (patched) issuer but a WRONG audience
  // must be REFUSED at connect (AUTH-3). Unlike the wrong-ISSUER path (C), which
  // returns Ok and stays anonymous, the allowed-issuer + wrong-audience path
  // returns Err from client_connected, and the host drops the socket — a
  // stronger, more explicit signal. `E-rejected.ok === true` means the driver
  // observed `.onConnectError`/disconnect rather than `.onConnect`. This is the
  // D18/CRITICAL-2 single-client control: if audience_allowed were inert (or
  // later widened to a list), the connection would be ACCEPTED here instead.
  if (dataOf('E-rejected').rejected !== true) {
    return {
      ok: false,
      reason:
        'E connected with a CORRECT-issuer JWT but a WRONG audience and was NOT refused at ' +
        'connect — audience_allowed accepted a token minted for another application (AUTH-3). ' +
        'This is the D18/CRITICAL-2 single-client control: an issuer-valid token must never ' +
        'provision here regardless of who it was minted for',
    };
  }

  const code = dataOf('B-startClaim').code;
  if (!isValidClaimCode(code)) {
    return { ok: false, reason: `claim code is not 64 lowercase hex (AUTH-60): '${code}'` };
  }

  const n2 = dataOf('N2').err;
  const n3 = dataOf('N3').err;
  if (typeof n2 !== 'string' || n2.indexOf(ERR_INVALID_CODE) === -1) {
    return {
      ok: false,
      reason: `N2 (well-formed, never-existed code) returned '${n2}', expected '${ERR_INVALID_CODE}'`,
    };
  }
  if (typeof n3 !== 'string' || n3.indexOf(ERR_INVALID_CODE) === -1) {
    return {
      ok: false,
      reason: `N3 (replay of the consumed code) returned '${n3}', expected '${ERR_INVALID_CODE}'`,
    };
  }
  if (n2 !== n3) {
    return {
      ok: false,
      reason:
        `N2 and N3 returned DIFFERENT strings ('${n2}' vs '${n3}') — a caller can now ` +
        'distinguish "never existed" from "already used", which is a claim-code oracle (AUTH-35)',
    };
  }
  return { ok: true, reason: `all ${MILESTONES.length} milestones asserted` };
}

// --- server-truth assertions over parsed SQL rows --------------------------

/**
 * `tables` = { account, guestClaim, monster } — each an array of cell arrays.
 *   account columns: identity, claimed_from, claimed_at_ms
 *   guest_claim: any columns (only the count matters)
 *   monster columns: owner_identity
 * `ids` = { a, b, c, d } hex identities.
 * Returns { ok, reason }.
 *
 * The "exactly 2 rows (A + D)" assertion subsumes the negative controls: C
 * (wrong issuer) connected anonymously and E (wrong audience) was refused at
 * connect, so neither may have an account row — any third row is a violation.
 * The explicit C check is kept as a clearer diagnostic; E has no identity
 * milestone to check against (it never connected), and the row-count bound
 * already forbids an E row.
 */
export function checkSqlTruth(tables, ids) {
  const account = tables.account || [];
  const guestClaim = tables.guestClaim || [];
  const monster = tables.monster || [];

  if (account.length !== 2) {
    return {
      ok: false,
      reason:
        `account holds ${account.length} row(s), expected exactly 2 (A + D). C (unrecognized ` +
        'issuer, anonymous) and E (wrong audience, refused at connect) must NEVER have ' +
        'provisioned one',
    };
  }
  if (account.some((r) => identityMatches(r[0], ids.c))) {
    return {
      ok: false,
      reason: 'an account row exists for C, whose JWT came from an issuer outside ALLOWED_ISSUERS',
    };
  }
  const aRow = account.find((r) => identityMatches(r[0], ids.a));
  const dRow = account.find((r) => identityMatches(r[0], ids.d));
  if (!aRow) return { ok: false, reason: "no account row for A (the claim's destination)" };
  if (!dRow) return { ok: false, reason: 'no account row for D (the second account holder)' };
  if (!identityMatches(aRow[1], ids.b)) {
    return {
      ok: false,
      reason:
        `A's claimed_from is '${aRow[1]}', expected B's identity '${ids.b}' — provenance ` +
        'was not stamped from the guest session that was claimed (AUTH-21)',
    };
  }
  if (!looksLikeEpochMs(aRow[2])) {
    return { ok: false, reason: `A's claimed_at_ms is not a timestamp: '${aRow[2]}'` };
  }
  if (looksLikeIdentity(dRow[1])) {
    return {
      ok: false,
      reason: `D's claimed_from is populated ('${dRow[1]}') — D never claimed anything`,
    };
  }
  if (guestClaim.length !== 0) {
    return {
      ok: false,
      reason:
        `guest_claim still holds ${guestClaim.length} row(s) after a successful claim — ` +
        'the code was not consumed, so it can be replayed (AUTH-34 single-use)',
    };
  }
  if (monster.length === 0) {
    return {
      ok: false,
      reason:
        'zero monster rows — the guest never received a starter, so the re-key assertion ' +
        'below would be vacuous',
    };
  }
  if (monster.some((r) => identityMatches(r[0], ids.b))) {
    return {
      ok: false,
      reason:
        "a monster row is still owned by B — rekey_all did not move the guest's game data " +
        'onto the account identity (AUTH-21/22)',
    };
  }
  if (!monster.some((r) => identityMatches(r[0], ids.a))) {
    return {
      ok: false,
      reason: 'no monster row is owned by A — the re-key lost the data entirely',
    };
  }
  return { ok: true, reason: 'account/guest_claim/monster server truth matches the claimed flow' };
}

// --- host-side acceptance of the second issuer (N1 disambiguation) ----------

/**
 * `reqLog` = the issuer stub's ordered list of request paths (already
 * slash-collapsed). The N1 control is only meaningful if the HOST actually
 * fetched and evaluated the second issuer's key material: "C got no account"
 * proves the module allowlist did the work ONLY if the host reached
 * verification and then rejected on the issuer — not if the token was dropped
 * before the host ever looked. This asserts the host fetched BOTH the primary
 * discovery (A/D/E were verified at all) AND the second issuer's discovery +
 * jwks (C reached verification). Returns { ok, reason }.
 */
export function checkHostSideAcceptance(reqLog) {
  const log = Array.isArray(reqLog) ? reqLog : [];
  const sawPrimaryDiscovery = log.some(
    (u) => u.indexOf('other') === -1 && u.indexOf('openid-configuration') !== -1,
  );
  const sawOtherDiscovery = log.some(
    (u) => u.indexOf('other') !== -1 && u.indexOf('openid-configuration') !== -1,
  );
  const sawOtherJwks = log.some((u) => u.indexOf('other') !== -1 && u.indexOf('jwks') !== -1);
  if (!sawPrimaryDiscovery) {
    return {
      ok: false,
      reason:
        'the host never fetched the primary discovery document — A/D/E were not verified against ' +
        `the stub at all (request log: ${JSON.stringify(log)})`,
    };
  }
  if (!sawOtherDiscovery || !sawOtherJwks) {
    return {
      ok: false,
      reason:
        "the host never fetched the SECOND issuer's discovery+jwks, so C's token was rejected " +
        'before verification. C proving "no account" is then meaningless: it would hold even if ' +
        'the module allowlist were inert. Request log: ' +
        JSON.stringify(log),
    };
  }
  return { ok: true, reason: "host fetched both issuers' discovery + the second issuer's jwks" };
}

// ===========================================================================
// M22-S9 pure deciders. The rig moves bytes; these decide, and every
// decision is a pure function over the parsed rows.
// ===========================================================================

/**
 * Parse M22S9_MANIFEST_TRANSCRIPTION into entries. Format per entry:
 * `table:Policy[(parent)]:col1+col2:1|0`, '|'-joined, sorted by table. THROWS
 * on any malformation — a half-parsed manifest silently narrows the truth pass
 * (parse ambiguity is fatal, memory-card doctrine).
 */
export function parseManifestTranscription(s) {
  if (typeof s !== 'string' || s.length === 0) {
    throw new Error('[s9/transcription-parse] transcription is not a non-empty string');
  }
  const out = [];
  const seen = new Set();
  for (const raw of s.split('|')) {
    const parts = raw.split(':');
    if (parts.length !== 4) {
      throw new Error('[s9/transcription-parse] entry does not have exactly 4 `:` fields: ' + raw);
    }
    const [table, policyRaw, colsRaw, exportRaw] = parts;
    if (!/^[a-z0-9_]+$/.test(table)) {
      throw new Error('[s9/transcription-parse] bad table name: ' + raw);
    }
    if (seen.has(table)) {
      throw new Error('[s9/transcription-parse] duplicate table entry: ' + table);
    }
    seen.add(table);
    let policy = policyRaw;
    let parent = null;
    const paren = policyRaw.indexOf('(');
    if (paren !== -1) {
      if (!policyRaw.endsWith(')')) {
        throw new Error('[s9/transcription-parse] unclosed parent in: ' + raw);
      }
      policy = policyRaw.slice(0, paren);
      parent = policyRaw.slice(paren + 1, -1);
      if (!/^[a-z0-9_]+$/.test(parent)) {
        throw new Error('[s9/transcription-parse] bad ViaJoin parent in: ' + raw);
      }
    }
    if (['Erase', 'Anonymize', 'ViaJoin', 'NotOwned'].indexOf(policy) === -1) {
      throw new Error('[s9/transcription-parse] unknown policy in: ' + raw);
    }
    if (policy === 'ViaJoin' && parent === null) {
      throw new Error('[s9/transcription-parse] ViaJoin without a parent in: ' + raw);
    }
    if (policy !== 'ViaJoin' && parent !== null) {
      throw new Error('[s9/transcription-parse] parent on a non-ViaJoin policy in: ' + raw);
    }
    const cols = colsRaw === '' ? [] : colsRaw.split('+');
    for (const c of cols) {
      if (!/^[a-z0-9_]+$/.test(c)) {
        throw new Error('[s9/transcription-parse] bad column name in: ' + raw);
      }
    }
    if ((policy === 'Erase' || policy === 'Anonymize') && cols.length === 0) {
      // Red-team CRITICAL-1: a zero-column Erase/Anonymize entry is an
      // UNATTEMPTED table — no SQL count ever runs for it, and the vacuity
      // list (which sees only zero COUNTS) never hears about it.
      throw new Error('[s9/zero-owner-cols] Erase/Anonymize entry with no owner columns: ' + raw);
    }
    if (exportRaw !== '0' && exportRaw !== '1') {
      throw new Error('[s9/transcription-parse] exportable flag must be 0|1 in: ' + raw);
    }
    out.push({ table, policy, parent, cols, exportable: exportRaw === '1' });
  }
  return out;
}

/** Extract the single COUNT(*) AS n value from decodeSqlJson row objects. */
export function countFromRows(rows) {
  if (
    !Array.isArray(rows) ||
    rows.length !== 1 ||
    typeof rows[0] !== 'object' ||
    rows[0] === null
  ) {
    throw new Error(
      '[s9/count-shape] COUNT query did not return exactly one row: ' + JSON.stringify(rows),
    );
  }
  const n = Number(rows[0].n);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(
      '[s9/count-shape] COUNT value is not a non-negative number: ' + JSON.stringify(rows[0]),
    );
  }
  return n;
}

/**
 * Find the FIRST milestone event with `step === name` in a (possibly partial)
 * NDJSON stream. Non-JSON noise and a truncated trailing line are skipped; a
 * malformed line never masks a later well-formed one.
 */
export function findS9Event(text, name) {
  for (const line of String(text == null ? '' : text).split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(t);
    } catch {
      continue;
    }
    if (ev !== null && typeof ev === 'object' && ev.step === name) return ev;
  }
  return null;
}

/**
 * Follow a spawned driver: its stdout decoded as one UTF-8 stream, the last 2000
 * characters of its stderr, and its end. The driver has ended once its stdio has
 * closed (`close`), so by then everything it printed has been read; a driver
 * whose `close` does not follow its `exit` within `graceMs` has ended with what
 * was read so far. `ended()` is null until then and one `{ code, signal }`
 * object after; `whenEnded` resolves with that object.
 */
export function trackDriver(child, graceMs = 2000) {
  const outDecoder = new StringDecoder('utf8');
  const errDecoder = new StringDecoder('utf8');
  let out = '';
  let errTail = '';
  let end = null;
  let grace = null;
  let resolveEnded;
  const whenEnded = new Promise((resolve) => {
    resolveEnded = resolve;
  });
  const finish = (code, signal) => {
    clearTimeout(grace);
    if (end !== null) return;
    end = { code, signal };
    resolveEnded(end);
  };
  child.stdout.on('data', (d) => {
    out += outDecoder.write(d);
  });
  child.stderr.on('data', (d) => {
    errTail = (errTail + errDecoder.write(d)).slice(-2000);
  });
  child.on('exit', (code, signal) => {
    grace = setTimeout(finish, graceMs, code, signal);
  });
  child.on('close', finish);
  return { out: () => out, errTail: () => errTail, ended: () => end, whenEnded };
}

/**
 * What a tracked driver said, for an error message: the milestones it reported
 * failed (the last 5, each with its data cut to 300 characters — a driver that
 * gives up names its step and reason this way, on stdout), its last 4 JSON
 * lines, and the end of its stderr.
 */
function driverReport(driver) {
  const jsonLines = driver
    .out()
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'));
  const failures = [];
  for (const line of jsonLines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const milestone = ev !== null && typeof ev === 'object' && typeof ev.step === 'string';
    if (!milestone || ev.ok === true) continue;
    failures.push(ev.step + ' ok:false ' + String(JSON.stringify(ev.data)).slice(0, 300));
  }
  return (
    'driver reported: ' +
    (failures.length > 0 ? failures.slice(-5).join(' | ') : 'no failed milestone') +
    '; last events: ' +
    jsonLines.slice(-4).join(' ~ ').slice(-900) +
    '; stderr tail: ' +
    driver.errTail().slice(-600)
  );
}

/**
 * Wait for milestone `name` on a tracked driver (`trackDriver`), polling every
 * 500 ms. The first event of that name decides: ok:true is returned, anything
 * else throws. A driver that has ended without it, and a wait longer than `ms`,
 * throw with the driver's exit status and `driverReport`. `opts.sleep` and
 * `opts.now` replace the timer and the clock.
 */
export async function waitDriverEvent(driver, name, ms, opts = {}) {
  const pause = opts.sleep ?? sleep;
  const now = opts.now ?? Date.now;
  const t0 = now();
  for (;;) {
    const ev = findS9Event(driver.out(), name);
    if (ev) {
      if (ev.ok !== true) {
        throw new Error(
          '[s9/orchestration] milestone ' + name + ' arrived ok:false: ' + JSON.stringify(ev.data),
        );
      }
      return ev;
    }
    const end = driver.ended();
    if (end !== null) {
      throw new Error(
        `[s9/orchestration] driver exited before emitting ${name} ` +
          `(exit ${end.code}, signal ${end.signal}; ${driverReport(driver)})`,
      );
    }
    if (now() - t0 > ms) {
      throw new Error(
        `[s9/orchestration] ${name} not observed within ${ms}ms (${driverReport(driver)})`,
      );
    }
    await pause(500);
  }
}

/**
 * The direction of the S9 wild-encounter walk's next step, given how many of its
 * steps the server has accepted. The walk starts one tile south of the zone-0
 * spawn, on floor with tall grass on the two tiles east of it: one step East
 * reaches the grass, and East/West from there stays on it, so every step moves
 * onto tall grass and rolls an encounter. The driver runs this function's own
 * source, so it reads nothing outside itself.
 */
export function s9ShuttleDir(n) {
  return n === 0 || n % 2 === 1 ? 'East' : 'West';
}

/**
 * STRICT S9 milestone verdict (red-team HIGH-5 shape): the S9-prefixed events
 * must be EXACTLY the roster — same set, same order, each ok:true, no
 * duplicates, no unknown S9 step — and NO event anywhere in the whole stream
 * (G22 legs included) may carry ok:false. `exitCode` must be exactly 0: a
 * driver that crashes after its last milestone is a broken run, not a green one.
 */
export function checkS9Milestones(events, exitCode) {
  if (!Array.isArray(events) || events.length === 0) {
    return { ok: false, reason: '[s9/milestones] driver emitted no milestones at all' };
  }
  for (const e of events) {
    if (e === null || typeof e !== 'object' || typeof e.step !== 'string') continue;
    if (e.ok !== true) {
      const err = e.data && e.data.err ? ' — ' + e.data.err : '';
      return { ok: false, reason: '[s9/milestones] event ' + e.step + ' reported failure' + err };
    }
  }
  const s9 = events.filter((e) => e && typeof e.step === 'string' && e.step.startsWith('S9-'));
  const names = s9.map((e) => e.step);
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  if (dupes.length > 0) {
    return { ok: false, reason: '[s9/milestones] duplicate S9 milestone(s): ' + dupes.join(',') };
  }
  if (names.join('|') !== S9_MILESTONES.join('|')) {
    return {
      ok: false,
      reason:
        '[s9/milestones] S9 stream is not exactly the roster in order. got: ' +
        names.join(' -> ') +
        ' ; expected: ' +
        S9_MILESTONES.join(' -> '),
    };
  }
  if (exitCode !== 0) {
    return {
      ok: false,
      reason: '[s9/driver-exit] driver exited ' + String(exitCode) + ', expected 0',
    };
  }
  const dataOf = (step) => {
    const e = s9.find((x) => x.step === step);
    return e && e.data && typeof e.data === 'object' ? e.data : {};
  };
  return { ok: true, reason: 'all ' + S9_MILESTONES.length + ' S9 milestones asserted', dataOf };
}

/**
 * Export-assembly verdict (PRV1-11/12/13, ADR-0232). `chunks` = driver digests
 * [{t, i, n, req, rows, seedField}] where rows === -1 means payload_json failed
 * a STRICT JSON.parse (red-team MEDIUM-9: a malformed export must fail here
 * even when its row count would coincidentally reconcile). `expected` = {
 * exportableTables, chunkRows, sqlCounts } with sqlCounts = the SQL-observed
 * A-scoped row count per exportable table at export time.
 */
export function checkExportAssembly(chunks, expected) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return { ok: false, reason: '[s9/export-empty] no export chunks observed' };
  }
  const reqs = new Set(chunks.map((c) => String(c.req)));
  if (reqs.size !== 1) {
    return {
      ok: false,
      reason: '[s9/export-request-id] expected one request_id, got ' + reqs.size,
    };
  }
  const n = chunks.length;
  const idx = chunks.map((c) => c.i).sort((a, b) => a - b);
  for (let k = 0; k < n; k++) {
    if (idx[k] !== k) {
      return {
        ok: false,
        reason:
          '[s9/export-contiguity] chunk_index multiset is not exactly 0..' +
          (n - 1) +
          ' (got ' +
          idx.join(',') +
          ')',
      };
    }
  }
  for (const c of chunks) {
    if (c.n !== n) {
      return {
        ok: false,
        reason: '[s9/export-total] chunk ' + c.i + ' says total_chunks=' + c.n + ', observed ' + n,
      };
    }
    if (c.rows === -1) {
      return {
        ok: false,
        reason:
          '[s9/export-parse] chunk ' + c.i + ' (' + c.t + ') payload_json failed strict JSON.parse',
      };
    }
    if (c.seedField === true) {
      return {
        ok: false,
        reason:
          '[s9/export-seed-leak] chunk ' +
          c.i +
          ' (' +
          c.t +
          ') carries a `seed` field — a wild individuality seed must never be exportable',
      };
    }
  }
  const got = new Set(chunks.map((c) => c.t));
  const want = new Set(expected.exportableTables);
  for (const t of want) {
    if (!got.has(t))
      return { ok: false, reason: '[s9/export-missing-table] no chunk for exportable table ' + t };
  }
  for (const t of got) {
    if (!want.has(t))
      return {
        ok: false,
        reason: '[s9/export-extra-table] chunk exists for NON-exportable table ' + t,
      };
  }
  // Per-table: chunk_index order, non-final chunks exactly full, final 1..=K,
  // and the reassembled row count reconciles with the SQL-observed count.
  let sawMultiChunk = false;
  for (const t of want) {
    const mine = chunks.filter((c) => c.t === t).sort((a, b) => a.i - b.i);
    if (mine.length > 1) sawMultiChunk = true;
    for (let k = 0; k < mine.length; k++) {
      const isFinal = k === mine.length - 1;
      const r = mine[k].rows;
      if (!isFinal && r !== expected.chunkRows) {
        return {
          ok: false,
          reason:
            '[s9/export-chunk-fill] non-final chunk of ' +
            t +
            ' holds ' +
            r +
            ' row(s), expected exactly ' +
            expected.chunkRows +
            ' — a one-chunk-per-row split is not chunks(K)',
        };
      }
      if (isFinal && (r < 0 || r > expected.chunkRows || (mine.length > 1 && r === 0))) {
        return {
          ok: false,
          reason: '[s9/export-chunk-fill] final chunk of ' + t + ' holds ' + r + ' row(s)',
        };
      }
    }
    const total = mine.reduce((acc, c) => acc + c.rows, 0);
    const sqlN = expected.sqlCounts[t];
    if (typeof sqlN !== 'number') {
      return {
        ok: false,
        reason: '[s9/export-reconcile] no SQL-observed count for exportable table ' + t,
      };
    }
    if (total !== sqlN) {
      return {
        ok: false,
        reason:
          '[s9/export-reconcile] ' +
          t +
          ' reassembles to ' +
          total +
          ' row(s) but SQL observed ' +
          sqlN,
      };
    }
  }
  if (!sawMultiChunk) {
    return {
      ok: false,
      reason:
        '[s9/export-no-split] no table spanned >=2 chunks — the sub-chunk boundary was never exercised (PRV1-13 vacuous)',
    };
  }
  return {
    ok: true,
    reason:
      'export assembled: ' +
      n +
      ' chunks across ' +
      want.size +
      ' tables, one request, contiguous, reconciled',
  };
}

/**
 * The post-cascade truth verdict (M22 §7.3). Every input is plain data built
 * by the rig; this function only decides. See ADR-0232 D4/D5 for the derivation
 * and non-vacuity contract. Returns { ok, reason, vacuous, detail }.
 */
export function checkCascadeTruth(input) {
  const { entries, pre, post, allowlist, allowlistCap, seededFloor, graceMs } = input;
  const fail = (reason) => ({ ok: false, reason, vacuous: [], detail: '' });
  if (!Array.isArray(entries) || entries.length !== 61) {
    return fail(
      '[s9/census] transcription entries: ' + (entries ? entries.length : 'none') + ', expected 61',
    );
  }
  if (!Array.isArray(allowlist) || allowlist.length > allowlistCap) {
    return fail('[s9/allowlist-cap] vacuity allowlist exceeds its cap of ' + allowlistCap);
  }
  for (const [t, why] of allowlist) {
    if (typeof why !== 'string' || why.length < 10) {
      return fail('[s9/allowlist-reason] allowlist entry ' + t + ' has no substantive reason');
    }
  }
  const allowed = new Set(allowlist.map(([t]) => t));
  const vacuous = [];
  let seededSum = 0;
  const anonymizeHandled = new Set([
    'account',
    'player',
    'profile',
    'battle',
    'battle_summary',
    'leaderboard_top',
  ]);

  for (const e of entries) {
    if (e.policy === 'Erase') {
      let preSum = 0;
      for (const c of e.cols) {
        const postN = post.aCounts[e.table] ? post.aCounts[e.table][c] : undefined;
        const preN = pre.aCounts[e.table] ? pre.aCounts[e.table][c] : undefined;
        if (typeof postN !== 'number' || typeof preN !== 'number') {
          return fail(
            '[s9/unattempted] no count was taken for ' +
              e.table +
              '.' +
              c +
              ' — an unattempted table is not a verified one',
          );
        }
        if (postN !== 0) {
          return fail(
            '[s9/erase-survivor] ' +
              e.table +
              '.' +
              c +
              ' still holds ' +
              postN +
              ' row(s) for the deleted identity',
          );
        }
        preSum += preN;
      }
      seededSum += preSum;
      if (preSum === 0) vacuous.push(e.table);
    } else if (e.policy === 'ViaJoin') {
      const postN = post.viaJoin[e.table];
      const preN = pre.viaJoin[e.table];
      if (typeof postN !== 'number' || typeof preN !== 'number') {
        return fail(
          '[s9/unattempted] no reachability count was taken for ViaJoin table ' + e.table,
        );
      }
      if (postN !== 0) {
        return fail(
          '[s9/viajoin-live] ' +
            e.table +
            ' still reachable via the deleted parent (' +
            postN +
            ' row(s))',
        );
      }
      seededSum += preN;
      if (preN === 0) vacuous.push(e.table);
    } else if (e.policy === 'Anonymize') {
      if (!anonymizeHandled.has(e.table)) {
        return fail(
          '[s9/anonymize-unhandled] a NEW Anonymize table (' +
            e.table +
            ') has no special-cased truth assert — write one before trusting this run',
        );
      }
    }
  }

  // Anonymize special cases — the row must SURVIVE and carry the tombstone.
  const acct = post.account;
  if (!acct || acct.present !== true)
    return fail('[s9/account-tombstone] the account row is GONE — Anonymize must never delete');
  if (acct.authIssuer !== TOMBSTONE_AUTH_ISSUER_E2E) {
    return fail(
      '[s9/account-tombstone] auth_issuer is ' +
        JSON.stringify(acct.authIssuer) +
        ', expected the tombstone sentinel',
    );
  }
  if (typeof acct.terminal !== 'number' || typeof acct.requested !== 'number') {
    return fail('[s9/account-tombstone] terminal_at_ms/deletion_requested_at_ms not both stamped');
  }
  if (acct.status !== 'pendingDeletion') {
    return fail(
      '[s9/account-tombstone] status is ' +
        JSON.stringify(acct.status) +
        ', expected pendingDeletion',
    );
  }
  if (acct.claimRetained !== true) {
    return fail(
      '[s9/account-provenance] claimed_from/claimed_at_ms were not retained through the cascade (AUTH-29)',
    );
  }
  if (acct.terminal - acct.requested < graceMs) {
    return fail(
      '[s9/grace-honored] terminal - requested = ' +
        (acct.terminal - acct.requested) +
        ' ms < the ' +
        graceMs +
        ' ms grace — the reaper fired before the (re-armed) request was due',
    );
  }
  if (
    !post.player ||
    post.player.present !== true ||
    post.player.name !== TOMBSTONE_DISPLAY_NAME_E2E
  ) {
    return fail(
      '[s9/player-tombstone] the player presence row (A is still connected) is missing or not tombstoned: ' +
        JSON.stringify(post.player),
    );
  }
  if (
    !post.profile ||
    post.profile.present !== true ||
    post.profile.name !== TOMBSTONE_DISPLAY_NAME_E2E
  ) {
    return fail(
      '[s9/profile-tombstone] the profile row is missing or not tombstoned: ' +
        JSON.stringify(post.profile),
    );
  }
  // sr-4b `leaderboard_top` (Anonymize): the membership survives the cascade re-derived — the
  // anonymize step rescans it after tombstoning A's profile name. The e2e world holds far fewer
  // than 100 profiles, so every profile row is a member, A's tombstoned row included.
  const lt = post.leaderboardTop;
  if (
    !lt ||
    !Array.isArray(lt.members) ||
    !Array.isArray(lt.profiles) ||
    typeof lt.aMember !== 'boolean'
  ) {
    return fail('[s9/leaderboard-unattempted] no leaderboard_top census was taken post-cascade');
  }
  if (lt.profiles.length >= 100) {
    return fail(
      '[s9/leaderboard-world] ' +
        lt.profiles.length +
        ' profiles: the every-profile-is-a-member assert needs fewer than 100',
    );
  }
  const ltMembers = [...lt.members].sort().join(',');
  const ltProfiles = [...lt.profiles].sort().join(',');
  if (ltMembers !== ltProfiles) {
    return fail(
      '[s9/leaderboard-membership] after the cascade leaderboard_top holds [' +
        ltMembers +
        '] but the profile rows are [' +
        ltProfiles +
        ']: with fewer than 100 profiles every profile is a member',
    );
  }
  if (lt.aMember !== true) {
    return fail(
      '[s9/leaderboard-anonymized-member] the deleted account`s anonymized profile is not a member: the cascade dropped or never re-derived its row',
    );
  }
  if (!post.battle1 || post.battle1.present !== true) {
    return fail(
      '[s9/battle-anonymize-gone] the terminal PvP battle row is GONE — Anonymize must never delete',
    );
  }
  if (post.battle1.aSideTombstoned !== true) {
    return fail(
      '[s9/battle-anonymize-side-a] the deleted side of the terminal battle was not swapped to the tombstone identity',
    );
  }
  if (post.battle1.dSideIntact !== true) {
    return fail(
      '[s9/battle-anonymize-side-b] the SURVIVING side of the terminal battle changed — over-anonymization is a failure, not a pass',
    );
  }

  // bt-7 `battle_summary` (Anonymize): telemetry rows are never deleted (the
  // total row count is unchanged across the cascade) and no surviving row names
  // the deleted identity on either side (both columns swapped to the tombstone).
  // Until bt-8 writes summaries the counts are 0 == 0 and 0: the assert is
  // live, the fixture is not — bt-8's organic summary writer makes it bite.
  if (
    !pre.battleSummary ||
    !post.battleSummary ||
    typeof pre.battleSummary.total !== 'number' ||
    typeof post.battleSummary.total !== 'number' ||
    typeof post.battleSummary.aRows !== 'number'
  ) {
    return fail('[s9/summary-unattempted] no battle_summary census was taken pre and post');
  }
  if (post.battleSummary.total !== pre.battleSummary.total) {
    return fail(
      '[s9/summary-anonymize-gone] battle_summary rows changed count across the cascade (' +
        pre.battleSummary.total +
        ' -> ' +
        post.battleSummary.total +
        ') — Anonymize must never delete',
    );
  }
  if (post.battleSummary.aRows !== 0) {
    return fail(
      '[s9/summary-anonymize-side] ' +
        post.battleSummary.aRows +
        ' battle_summary row(s) still name the deleted identity on a side',
    );
  }

  // NotOwned world content must SURVIVE (an erase-everything cascade would
  // otherwise pass every A-scoped zero-count above).
  if (
    !post.world ||
    !(post.world.species > 0) ||
    !(post.world.zones > 0) ||
    post.world.config !== 1
  ) {
    return fail(
      '[s9/world-nuked] seeded world content did not survive the cascade: ' +
        JSON.stringify(post.world),
    );
  }
  // Bystander: D's rows byte-count-identical across the snapshot window, and D
  // never entered the deletion state machine.
  const preD = JSON.stringify(pre.dCounts);
  const postD = JSON.stringify(post.dCounts);
  if (preD !== postD) {
    return fail(
      '[s9/bystander] the bystander account rows changed across the cascade: pre=' +
        preD +
        ' post=' +
        postD,
    );
  }
  if (post.dAccountActive !== true) {
    return fail(
      '[s9/bystander] the bystander account is not Active/terminal-free after the cascade',
    );
  }

  for (const t of vacuous) {
    if (!allowed.has(t)) {
      return fail(
        '[s9/vacuous] ' +
          t +
          ' had ZERO pre-cascade rows for the subject and is not on the declared allowlist — the run never actually tested its erasure. vacuous=' +
          JSON.stringify(vacuous),
      );
    }
  }
  if (seededSum < seededFloor) {
    return fail(
      '[s9/seed-floor] only ' +
        seededSum +
        ' subject-scoped rows existed pre-cascade (floor ' +
        seededFloor +
        ') — the loaded-account seed did not happen',
    );
  }
  return {
    ok: true,
    reason: 'cascade truth held over 60 classified entries',
    vacuous,
    detail: 'seeded=' + seededSum + ' vacuous=[' + vacuous.join(',') + ']',
  };
}

/**
 * Build the owner-SQL seed statements for the subject (pure — the rig executes
 * them). >500 playtest_event rows (batched) + wallet + inventory + conversation
 * + quest + heal_cooldown, plus the two column bumps that make the subject's
 * starter monster evolvable. player_dialogue_state is NOT here (Vec<String>
 * columns are not DML-expressible — probed 400): the subject's first
 * `join_game` writes its row organically (the starter marker).
 *
 * The subject already owns the starter kit's inventory stacks (item 1 x2,
 * item 3 x1) and wallet row from that join. One stack per (owner, item) is a
 * server invariant (`item_count` and `consume_n` read the first row), so the
 * inventory seed is DELETE-then-INSERT like the PK-on-owner tables: the
 * subject's own stacks are deleted first, and the seeded rows are its only
 * stacks.
 *
 * `aMonsterId`: the subject's own starter monster id, as a
 * DECIMAL STRING — the driver emits it through the `S9-presence-ready` payload
 * because the SDK hands it over as a BigInt, and a Number round-trip would
 * silently lose precision on a large auto_inc id. It drives the two
 * monster-keyed UPDATEs that open content evolution edge 2, which is what lets
 * the driver's `S9-evolve-notice` step evolve species 1 -> 5 and so write a
 * REAL `pending_evolution_notice` row before the cascade. A `Vec<struct>`
 * column is not DML-insertable, so this organic write is the only way that
 * table can carry a pre-cascade row at all (the vacuity allowlist is
 * hard-capped and full).
 */
export function buildSeedStatements(aHex, playtestRows, baseMs, aMonsterId, battle1Id) {
  if (typeof aHex !== 'string' || !/^0x[0-9a-f]{64}$/.test(aHex)) {
    throw new Error('[s9/seed-build] subject identity is not 0x + 64 lowercase hex: ' + aHex);
  }
  if (typeof battle1Id !== 'string' || !/^[1-9][0-9]*$/.test(battle1Id)) {
    throw new Error(
      '[s9/seed-build] battle1 id must be a positive decimal string, got ' + battle1Id,
    );
  }
  if (typeof aMonsterId !== 'string' || !/^[1-9][0-9]*$/.test(aMonsterId)) {
    throw new Error(
      '[s9/seed-build] subject monster id must be a positive decimal string, got ' + aMonsterId,
    );
  }
  if (!Number.isInteger(playtestRows) || playtestRows <= 500) {
    throw new Error(
      '[s9/seed-build] playtestRows must exceed 500 (the loaded-account brief), got ' +
        playtestRows,
    );
  }
  // The stamp must be NEAR NOW (injected): an epoch-adjacent created_at_ms puts
  // every seeded row past the ADR-0131 playtest-event TTL, and the periodic
  // playtest reaper would then erase the seed MID-RUN — a count collapse that
  // reads as a cascade bug instead of a fixture bug.
  if (!Number.isInteger(baseMs) || baseMs < 1_000_000_000_000) {
    throw new Error('[s9/seed-build] baseMs must be a modern epoch-ms stamp, got ' + baseMs);
  }
  const stmts = [];
  // The three PK-on-owner tables are DELETE-then-INSERT: the subject may already
  // own a row (the wallet the starter kit wrote at join, or one re-keyed onto A
  // by the G22 guest claim), and SQL DML has no upsert. The inventory is
  // DELETE-then-INSERT too: the subject owns the kit's stacks of items 1 and 3,
  // and a second stack of either would break one stack per (owner, item).
  stmts.push('DELETE FROM player_wallet WHERE owner_identity = ' + aHex);
  stmts.push('DELETE FROM heal_cooldown WHERE owner_identity = ' + aHex);
  stmts.push('DELETE FROM player_conversation WHERE owner_identity = ' + aHex);
  stmts.push('DELETE FROM inventory WHERE owner_identity = ' + aHex);
  stmts.push('INSERT INTO player_wallet (owner_identity, balance) VALUES (' + aHex + ', 500)');
  stmts.push(
    'INSERT INTO inventory (inv_id, owner_identity, item_id, count) VALUES ' +
      '(0, ' +
      aHex +
      ', 1, 2), (0, ' +
      aHex +
      ', 2, 1), (0, ' +
      aHex +
      ', 3, 1)',
  );
  stmts.push(
    'INSERT INTO player_conversation (owner_identity, npc_entity_id, current_node_id) VALUES (' +
      aHex +
      ', 7, ' +
      "'s9_node'" +
      ')',
  );
  stmts.push(
    'INSERT INTO player_quest (pq_id, owner_identity, quest_id, step_index) VALUES (0, ' +
      aHex +
      ', ' +
      "'quest_001'" +
      ', 1)',
  );
  stmts.push(
    'INSERT INTO heal_cooldown (owner_identity, last_heal_at_ms) VALUES (' + aHex + ', 1)',
  );
  // The subject's checked account: the one row the export carries and the cascade erases. No
  // check can write it here (the host refuses a request to the rig's loopback issuer), so it is
  // seeded. Its check time lies a day past the run, so no connection of the run arms a re-check
  // and the module sends nothing to an account service.
  stmts.push('DELETE FROM world_account WHERE identity = ' + aHex);
  stmts.push(
    'INSERT INTO world_account (handle, identity, entitled, checked_at_ms, is_host) VALUES (' +
      "'s9.handle', " +
      aHex +
      ', true, ' +
      (baseMs + 86_400_000) +
      ', false)',
  );
  // The subject's move record, which the export carries and the cascade erases beside the
  // checked account. Only a check that moves a character writes one, so it is seeded.
  stmts.push('DELETE FROM world_move WHERE identity = ' + aHex);
  stmts.push(
    'INSERT INTO world_move (identity, moved_at_ms) VALUES (' + aHex + ', ' + baseMs + ')',
  );
  // 20r-d: the ONE organic pre-cascade writer for
  // `pending_evolution_notice`. `UPDATE <table> SET <col> = <literal> WHERE
  // <col> = <literal>` is measured-expressible on spacetime 2.8.1 (an INSERT
  // is not: the row's `entries` column is a Vec of a nested SpacetimeType).
  //
  // THE EDGE IS CONTENT EDGE 2 (species 1 -> 5 Embersworn), NOT the level-20
  // edge 1, and that choice is MEASURED, not stylistic: `roll_encounter`
  // filters the zone table by the PLAYER's own level, zone 0's three bands top
  // out at level 8, and a level-20 subject therefore makes zone 0 permanently
  // silent — the later `S9-wild-live` step then burns all 80 shuttle steps
  // without an encounter (measured twice). Edge 2 asks for `min_level: 1`,
  // 150 Fire essence and Trust >= Friendly, so it leaves the subject's LEVEL
  // untouched and the wild encounter reachable.
  //
  // Trust is smoothed: `(fav + 10) / (fav + unfav + 20)`, so 40 favorable and
  // 0 unfavorable events read as 83% = Devoted, comfortably past Friendly's
  // 60% floor. Two single-assignment UPDATEs rather than one two-assignment
  // statement: the single-column form is the one this rig has measured.
  // bt-16 (BT16.3): the two scalar-only tactical join tables are no longer hand
  // seeded — both are ORGANIC now. battle1 (the accepted PvP challenge) writes
  // its own `battle_secret` row (PK battle_id: the old INSERT would clash), and
  // the grass encounter's tactical wild battle writes `battle_secret` and its
  // `battle_wild_unit` rows, so their ViaJoin(battle) sweep is proven on rows the
  // live paths wrote. (bt-7 seeded them under battle1 while no live path could.)
  stmts.push('UPDATE monster SET essence_fire = 150 WHERE monster_id = ' + aMonsterId);
  stmts.push('UPDATE monster SET trust_favorable_count = 40 WHERE monster_id = ' + aMonsterId);
  const batch = 50;
  let emitted = 0;
  while (emitted < playtestRows) {
    const rows = [];
    for (let i = 0; i < batch && emitted < playtestRows; i++, emitted++) {
      rows.push('(0, ' + aHex + ', 1, ' + (baseMs + emitted) + ', 0, 1, 500, 0, true)');
    }
    stmts.push(
      'INSERT INTO playtest_event (event_id, identity, kind, created_at_ms, battle_id, species_id, hp_permille, bait_item_id, success) VALUES ' +
        rows.join(', '),
    );
  }
  return stmts;
}

// --- orphan marker ----------------------------------------------------------

// One marker per checkout: concurrent runs from two checkouts never read or delete each other's.
// `repoRealpath` is the repo root's realpath, so two spellings of one checkout share a marker.
export function accountE2eMarkerPath(repoRealpath, tmpDir) {
  const tag = createHash('sha256').update(repoRealpath).digest('hex').slice(0, 16);
  return path.join(tmpDir, `mr-acct-e2e-${tag}.pid`);
}

// The host's data directory, inside the run's temp dir: the host locks `spacetime.pid` there
// even with `--in-memory`, so the default data directory is never read or locked.
export function stdbDataDir(tmp) {
  return path.join(tmp, 'stdb-data');
}

export function stdbStartArgs(port, dataDir) {
  return ['start', '--in-memory', '--data-dir', dataDir, '--listen-addr', '127.0.0.1:' + port];
}

// The run's own CLI config, inside its temp dir: every `spacetime` call but `start` runs as the
// identity the run's host issued, never the operator's login (scripts/local-host-login.mjs).
export function cliConfigPath(tmp) {
  return path.join(tmp, 'spacetime-cli', 'cli.toml');
}

// The argv of a `spacetime` call against the run's CLI config.
export function spacetimeArgs(cliConfig, args) {
  return ['--config-path', cliConfig, ...args];
}

// `pid` is the runner (`node evals/run.mjs`, which imports this eval in-process); `hostPid` is the
// `spacetime start` child, null until it has been spawned.
export function formatMarker(m) {
  return JSON.stringify({
    pid: m.pid,
    hostPid: m.hostPid,
    dataDir: m.dataDir,
    stdb: m.stdb,
    issuer: m.issuer,
    tmp: m.tmp,
  });
}

export function parseMarker(text) {
  try {
    const m = JSON.parse(text);
    if (!isPid(m.pid)) return null;
    const hostPid = m.hostPid ?? null;
    if (hostPid !== null && !isPid(hostPid)) return null;
    return { pid: m.pid, hostPid, dataDir: m.dataDir, stdb: m.stdb, issuer: m.issuer, tmp: m.tmp };
  } catch {
    return null;
  }
}

function isPid(v) {
  return Number.isInteger(v) && v > 0;
}

const RUNNER_NEEDLES = ['evals/run.mjs', 'account-e2e.eval.mjs'];

// The value of the last `--data-dir` in a space-joined command line: the `spacetime` CLI puts the
// default data directory first and the caller's after it, and the last one wins.
function lastDataDir(cmd) {
  const argv = cmd.split(' ');
  const i = argv.lastIndexOf('--data-dir');
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * What the orphan sweep does with the marker a previous run left. `probes.alive(pid)` and
 * `probes.cmdline(pid)` return null when they cannot read the process; an unreadable process is
 * never killed. A live runner is another run of this checkout: refuse rather than kill it. A dead
 * runner's host is killed only when the last `--data-dir` on its command line is the recorded data
 * directory, so a recycled pid survives. Returns { action: 'none' | 'kill' | 'refuse', pid, note }.
 */
export function decideOrphanSweep(marker, probes) {
  if (!marker) return { action: 'none', pid: null, note: 'no marker' };
  const runner = marker.pid;
  const runnerAlive = probes.alive(runner);
  if (runnerAlive !== false) {
    const cmd = runnerAlive ? probes.cmdline(runner) : null;
    if (cmd === null) {
      return {
        action: 'none',
        pid: runner,
        note: `runner pid ${runner} unreadable; nothing killed`,
      };
    }
    if (RUNNER_NEEDLES.some((n) => cmd.includes(n))) {
      return {
        action: 'refuse',
        pid: runner,
        note: `another account-e2e run of this checkout is live (runner pid ${runner})`,
      };
    }
  }
  const host = marker.hostPid;
  if (host === null || host === undefined) {
    return { action: 'none', pid: null, note: 'stale marker had no host' };
  }
  const hostAlive = probes.alive(host);
  if (!hostAlive) {
    const why = hostAlive === null ? 'unreadable' : 'already gone';
    return { action: 'none', pid: host, note: `orphan host pid ${host} ${why}` };
  }
  const hostCmd = probes.cmdline(host);
  if (hostCmd === null) {
    return { action: 'none', pid: host, note: `orphan host pid ${host} unreadable; not killed` };
  }
  if (marker.dataDir && lastDataDir(hostCmd) === marker.dataDir) {
    return {
      action: 'kill',
      pid: host,
      note: `orphan host pid ${host} serves the recorded data dir`,
    };
  }
  return {
    action: 'none',
    pid: host,
    note: `pid ${host} is no longer the orphan host; not killed`,
  };
}

// Spec §9 residual risk 1, required-exact language. Imported by
// client/src/ui/privacyBanner.test.ts, which pins the in-app wording to it. It
// must never acquire a `\\` escape (a formatter escaping an apostrophe has
// truncated a text pin in this repo before); the quote style is biome's.
export const PIN_PSEUDONYMIZATION =
  'Direct name/display fields are severed on deletion. The `Identity` key and its associated timestamps/behavioral history are not purged from multi-user or historical rows; this is a documented, accepted pseudonymization limitation, not erasure.';

// ===========================================================================
// LIVE RIG — imperative, isolated below every pure decision.
// ===========================================================================

const httpOrigin = (port) => 'http:/' + '/127.0.0.1:' + port;
const wsOrigin = (port) => 'ws:/' + '/127.0.0.1:' + port;
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function reservePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

/**
 * `run` without blocking the event loop. The G22 issuer stub lives in THIS
 * process: a synchronous CLI call during a snapshot stalls every host-side
 * key refresh against the stub, and the host then holds its validator lock
 * until the CLI is killed (measured bt-7: a 62 s auth stall that ended 2 s
 * after the SIGTERM, four runs out of four). The S9 orchestration therefore
 * awaits its CLI calls.
 */
function runAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', ...opts }, (e, stdout, stderr) => {
      if (!e) {
        resolve({ ok: true, stdout: String(stdout), stderr: '' });
        return;
      }
      resolve({
        ok: false,
        stdout: String(stdout || ''),
        stderr: String(stderr || e.message || '').slice(-1500),
        status: typeof e.code === 'number' ? e.code : null,
        signal: e.signal === undefined ? null : e.signal,
        code: e.code === undefined ? null : String(e.code),
      });
    });
  });
}

function run(cmd, args, opts) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    });
    return { ok: true, stdout: String(stdout), stderr: '' };
  } catch (e) {
    return {
      ok: false,
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || e.message || '').slice(-1500),
      // The spawn outcome, so a 60 s timeout (SIGTERM, no exit status) is
      // never mistaken for a server-side rejection (which has a status).
      status: e.status === undefined ? null : e.status,
      signal: e.signal === undefined ? null : e.signal,
      code: e.code === undefined ? null : String(e.code),
    };
  }
}

function toolPresent(cmd, args) {
  return run(cmd, args).ok;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function genKeyPair() {
  return wc.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
}

async function publicJwk(pub, kid) {
  const jwk = await wc.subtle.exportKey('jwk', pub);
  return { ...jwk, kid, use: 'sig', alg: 'ES256' };
}

// ES256: webcrypto's ECDSA signature is already raw r||s, which is the JWS wire
// format — no DER conversion and no dependency (spike S5).
async function mintJwt(keyPair, kid, iss, sub, aud, extraClaims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64u(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }));
  const payload = b64u(
    JSON.stringify({ iss, sub, aud, iat: now, exp: now + 3600, ...extraClaims }),
  );
  const data = new TextEncoder().encode(header + '.' + payload);
  const sig = await wc.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, data);
  return header + '.' + payload + '.' + b64u(sig);
}

async function startIssuerStub(port) {
  const origin = httpOrigin(port);
  const iss1 = origin + '/';
  const iss2 = origin + '/other/';
  const k1 = await genKeyPair();
  const k2 = await genKeyPair();
  const jwks1 = { keys: [await publicJwk(k1.publicKey, 'e2e-k1')] };
  const jwks2 = { keys: [await publicJwk(k2.publicKey, 'e2e-k2')] };
  const reqLog = [];
  const config = (issuer, other) =>
    JSON.stringify({
      issuer,
      jwks_uri: origin + (other ? '/other' : '') + '/jwks',
      authorization_endpoint: origin + '/authorize',
      token_endpoint: origin + '/token',
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['ES256'],
    });
  const server = createServer((req, res) => {
    const url = String(req.url || '').replace(/\/{2,}/g, '/');
    reqLog.push(url);
    res.setHeader('content-type', 'application/json');
    const other = url.indexOf('other') !== -1;
    if (url.indexOf('openid-configuration') !== -1) res.end(config(other ? iss2 : iss1, other));
    else if (url.indexOf('jwks') !== -1) res.end(JSON.stringify(other ? jwks2 : jwks1));
    else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, reqLog, iss1, iss2, k1, k2 };
}

// The loader hook + driver are GENERATED into the temp dir at runtime: nothing
// outside the repo is referenced, and the driver is versioned with this eval.
const TSRESOLVE_SRC = [
  '// Resolve extensionless relative TS specifiers (generated bindings style).',
  'export async function resolve(specifier, context, next) {',
  '  try {',
  '    return await next(specifier, context);',
  '  } catch (err) {',
  '    const rel = specifier.startsWith("./") || specifier.startsWith("../");',
  '    const bare =',
  '      !specifier.endsWith(".ts") && !specifier.endsWith(".js") && !specifier.endsWith(".mjs");',
  '    if (rel && bare) return next(specifier + ".ts", context);',
  '    throw err;',
  '  }',
  '}',
  '',
].join('\n');

function registerSrc(tsresolvePath) {
  return [
    "import { register } from 'node:module';",
    "import { pathToFileURL } from 'node:url';",
    'register(' + JSON.stringify(tsresolvePath) + ", pathToFileURL('./'));",
    '',
  ].join('\n');
}

// No backticks in this source. Every element is emitted verbatim but one: the
// source of `s9ShuttleDir`, the walk the driver shares with its test.
const DRIVER_SRC = [
  "import { pathToFileURL } from 'node:url';",
  "import { webcrypto as wc } from 'node:crypto';",
  "import { existsSync } from 'node:fs';",
  '',
  'const CLIENT = process.env.MR_CLIENT_DIR;',
  'const uri = process.env.MR_STDB_WS;',
  'const db = process.env.MR_DB;',
  'const jwtA = process.env.MR_JWT_A;',
  'const jwtC = process.env.MR_JWT_C;',
  'const jwtD = process.env.MR_JWT_D;',
  'const jwtE = process.env.MR_JWT_E;',
  '',
  'const mod = await import(pathToFileURL(CLIENT + "/src/module_bindings/index.ts").href);',
  'const DbConnection = mod.DbConnection;',
  '',
  'function emit(step, ok, data) {',
  '  process.stdout.write(JSON.stringify({ step: step, ok: ok, data: data }) + "\\n");',
  '}',
  'function bail(step, err) {',
  '  emit(step, false, { err: String((err && err.message) || err) });',
  '  process.exit(1);',
  '}',
  'const killer = setTimeout(function () { bail("timeout", "driver 420s timeout"); }, 420000);',
  'const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };',
  '',
  'function connectOnce(token) {',
  '  return new Promise(function (resolve, reject) {',
  '    let b = DbConnection.builder().withUri(uri).withDatabaseName(db);',
  '    if (token) b = b.withToken(token);',
  '    b.onConnect(function (c, identity) {',
  '      resolve({ conn: c, identity: identity.toHexString(), idObj: identity });',
  '    })',
  '      .onConnectError(function (_ctx, err) { reject(err); })',
  '      .build();',
  '  });',
  '}',
  '',
  '// AUTH-3 path: an allowed-issuer + wrong-audience token makes client_connected',
  '// return Err, so the host DROPS the socket -> .onConnectError (or a disconnect)',
  '// fires and .onConnect never does. Resolves { rejected:true } on refusal,',
  '// { rejected:false, conn } if it unexpectedly connects. A 15s silence is treated',
  '// as rejected:false so a hang is a LOUD failure (E-rejected.ok===false), never a',
  '// false pass.',
  'function connectExpectReject(token) {',
  '  return new Promise(function (resolve) {',
  '    let settled = false;',
  '    const done = function (v) { if (!settled) { settled = true; resolve(v); } };',
  '    const t = setTimeout(function () { done({ rejected: false, conn: null }); }, 15000);',
  '    let b = DbConnection.builder().withUri(uri).withDatabaseName(db);',
  '    if (token) b = b.withToken(token);',
  '    b.onConnect(function (c) { clearTimeout(t); done({ rejected: false, conn: c }); })',
  '      .onConnectError(function () { clearTimeout(t); done({ rejected: true }); })',
  '      .onDisconnect(function () { clearTimeout(t); done({ rejected: true }); })',
  '      .build();',
  '  });',
  '}',
  '',
  'function applied(conn, queries) {',
  '  return new Promise(function (resolve, reject) {',
  '    conn',
  '      .subscriptionBuilder()',
  '      .onApplied(function () { resolve(); })',
  '      .onError(function (_ctx, err) { reject(err); })',
  '      .subscribe(queries);',
  '  });',
  '}',
  '',
  'function accountRows(conn) {',
  '  const h = conn.db.my_account;',
  '  if (!h) throw new Error("no my_account table handle on the connection");',
  '  const out = [];',
  '  for (const r of h.iter()) out.push(r);',
  '  return out;',
  '}',
  '',
  'function hex32() {',
  '  const bytes = new Uint8Array(32);',
  '  wc.getRandomValues(bytes);',
  '  let s = "";',
  '  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");',
  '  return s;',
  '}',
  '',
  'async function tryReducer(promise) {',
  '  try {',
  '    await promise;',
  '    return { ok: true, err: null };',
  '  } catch (e) {',
  '    return { ok: false, err: String((e && e.message) || e) };',
  '  }',
  '}',
  '',
  s9ShuttleDir.toString(),
  '',
  'try {',
  '  const a = await connectOnce(jwtA);',
  '  emit("A-connect", true, { identity: a.identity });',
  '  await applied(a.conn, ["SELECT * FROM my_account"]);',
  '  const aRows = accountRows(a.conn);',
  '  emit("A-applied", true, {',
  '    rows: aRows.length,',
  '    issuer: aRows.length > 0 ? aRows[0].authIssuer : null,',
  '  });',
  '',
  '  const b = await connectOnce(null);',
  '  emit("B-connect", true, { identity: b.identity });',
  '  await applied(b.conn, ["SELECT * FROM player"]);',
  '  const joined = await tryReducer(b.conn.reducers.joinGame({ name: "guest e2e" }));',
  '  emit("B-join", joined.ok, { err: joined.err });',
  '',
  '  const code = hex32();',
  '  const started = await tryReducer(b.conn.reducers.startGuestClaim({ code: code }));',
  '  emit("B-startClaim", started.ok, { code: code, err: started.err });',
  '',
  '  const never = hex32();',
  '  const n2 = await tryReducer(a.conn.reducers.completeGuestClaim({ code: never }));',
  '  emit("N2", !n2.ok, { err: n2.err });',
  '',
  '  b.conn.disconnect();',
  '  await sleep(500);',
  '  emit("B-disconnect", true, {});',
  '',
  '  let attempts = 0;',
  '  let last = { ok: false, err: "never attempted" };',
  '  for (let i = 0; i < 20; i++) {',
  '    attempts++;',
  '    last = await tryReducer(a.conn.reducers.completeGuestClaim({ code: code }));',
  '    if (last.ok) break;',
  '    if (String(last.err).indexOf("close your other tab") === -1) break;',
  '    await sleep(500);',
  '  }',
  '  emit("A-complete", last.ok, { attempts: attempts, err: last.err });',
  '',
  '  const d = await connectOnce(jwtD);',
  '  emit("D-connect", true, { identity: d.identity });',
  '  await applied(d.conn, ["SELECT * FROM my_account"]);',
  '  emit("D-applied", true, { rows: accountRows(d.conn).length });',
  '',
  '  const n3 = await tryReducer(d.conn.reducers.completeGuestClaim({ code: code }));',
  '  emit("N3", !n3.ok, { err: n3.err });',
  '',
  '  const c = await connectOnce(jwtC);',
  '  emit("C-connect", true, { identity: c.identity });',
  '  await applied(c.conn, ["SELECT * FROM my_account"]);',
  '  emit("C-applied", true, { rows: accountRows(c.conn).length });',
  '',
  '  const eRej = await connectExpectReject(jwtE);',
  '  emit("E-rejected", eRej.rejected === true, { rejected: eRej.rejected });',
  '  if (eRej.conn) { try { eRej.conn.disconnect(); } catch (ignored) {} }',
  '',
  '',
  '  // ---- M22-S9 flow (ADR-0232): loaded account -> delete -> real cascade ----',
  '  const GO = process.env.MR_S9_GO;',
  '  const ERR_EXPORT = process.env.MR_S9_ERR_EXPORT;',
  '  const ERR_TERMINAL = process.env.MR_S9_ERR_TERMINAL;',
  '  function iterRows(conn, handle) {',
  '    const h = conn.db[handle];',
  '    if (!h) throw new Error("no table handle " + handle);',
  '    const out = [];',
  '    for (const r of h.iter()) out.push(r);',
  '    return out;',
  '  }',
  '  function stripHexS9(x) {',
  '    const v = String(x).toLowerCase();',
  '    return v.startsWith("0x") ? v.slice(2) : v;',
  '  }',
  '  async function waitGo(n, ms) {',
  '    const f = GO + n;',
  '    const t0 = Date.now();',
  '    while (!existsSync(f)) {',
  '      if (Date.now() - t0 > ms) bail("S9-go-wait", "go-file " + n + " never arrived within " + ms + "ms");',
  '      await sleep(400);',
  '    }',
  '  }',
  '  async function pollFor(label, ms, step, fn) {',
  '    const t0 = Date.now();',
  '    for (;;) {',
  '      const v = fn();',
  '      if (v !== undefined && v !== null && v !== false) return v;',
  '      if (Date.now() - t0 > ms) bail(step, label + " not observed within " + ms + "ms");',
  '      await sleep(600);',
  '    }',
  '  }',
  '  await applied(d.conn, ["SELECT * FROM my_battle", "SELECT * FROM my_monster_pub", "SELECT * FROM battle_challenge"]);',
  '  const dJoin = await tryReducer(d.conn.reducers.joinGame({ name: "dave s9" }));',
  '  emit("S9-D-join", dJoin.ok, dJoin);',
  '  await applied(a.conn, ["SELECT * FROM my_battle", "SELECT * FROM my_monster_pub", "SELECT * FROM my_export_bundle", "SELECT * FROM battle_challenge", "SELECT * FROM my_trade_session", "SELECT * FROM player", "SELECT * FROM my_pending_evolution_notices", "SELECT * FROM my_tactical_battle"]);',
  '  const aJoin = await tryReducer(a.conn.reducers.joinGame({ name: "alice s9" }));',
  '  emit("S9-A-join", aJoin.ok, aJoin);',
  '  const aMon = iterRows(a.conn, "my_monster_pub").filter(function (r) { return stripHexS9(r.ownerIdentity.toHexString()) === stripHexS9(a.identity); });',
  '  if (aMon.length === 0) bail("S9-A-join", "A owns no monster after join (claim re-key + join both failed to grant)");',
  '  const aMonId = aMon[0].monsterId;',
  '  // Challenge DIRECTION is load-bearing (ADR-0232 F1): battle1 must carry',
  '  // player_identity = D so the cascade 6a wild write-back GC (ADR-0077',
  '  // keep-latest, keyed on the WILD battle PLAYER axis = A) cannot delete the',
  '  // terminal PvP battle the Anonymize assert needs; the opponent-axis GC',
  '  // skips WILD battles by construction.',
  '  const dMonPre = iterRows(d.conn, "my_monster_pub").filter(function (r) { return stripHexS9(r.ownerIdentity.toHexString()) === stripHexS9(d.identity); });',
  '  if (dMonPre.length === 0) bail("S9-challenge1", "D owns no monster after join");',
  '  const ch1 = await tryReducer(d.conn.reducers.challengePvp({ target: a.idObj, partyIds: [dMonPre[0].monsterId] }));',
  '  emit("S9-challenge1", ch1.ok, ch1);',
  '  const ch1Row = await pollFor("incoming challenge on A", 20000, "S9-accept1", function () {',
  '    const rows = iterRows(a.conn, "battle_challenge").filter(function (r) { return stripHexS9(r.target.toHexString()) === stripHexS9(a.identity); });',
  '    return rows.length > 0 ? rows[0] : null;',
  '  });',
  '  const acc1 = await tryReducer(a.conn.reducers.acceptChallenge({ challengeId: ch1Row.challengeId, partyIds: [aMonId] }));',
  '  emit("S9-accept1", acc1.ok, acc1);',
  '  const b1 = await pollFor("live pvp battle on A", 20000, "S9-battle1-live", function () {',
  '    const rows = iterRows(a.conn, "my_battle").filter(function (r) { return r.state.outcome.tag === "Ongoing"; });',
  '    return rows.length > 0 ? rows[0] : null;',
  '  });',
  '  // bt-16: the accept opened a TACTICAL battle in Deploying, and a Deploying side that',
  '  // disconnects CANCELS it unrated (no rating, so no profile rows). Both sides deploy',
  '  // their one monster and the battle reaches Active BEFORE D disconnects, so the',
  '  // disconnect is a FORFEIT of a live PvP battle (settle_pvp_battle: rating + profile rows).',
  '  const depD = await tryReducer(d.conn.reducers.deployUnits({ battleId: b1.battleId, picks: [{ monsterId: dMonPre[0].monsterId, slot: 0 }] }));',
  '  const depA = await tryReducer(a.conn.reducers.deployUnits({ battleId: b1.battleId, picks: [{ monsterId: aMonId, slot: 0 }] }));',
  '  if (!depD.ok || !depA.ok) bail("S9-battle1-live", "deploy refused: D=" + depD.err + " A=" + depA.err);',
  '  await pollFor("battle1 Active on A", 20000, "S9-battle1-live", function () { const rows = iterRows(a.conn, "my_tactical_battle").filter(function (r) { return String(r.battleId) === String(b1.battleId) && r.phase.tag === "Active"; }); return rows.length > 0 ? rows[0] : null; });',
  '  emit("S9-battle1-live", true, { battleId: String(b1.battleId), phase: "Active" });',
  '  d.conn.disconnect();',
  '  const b1t = await pollFor("battle1 terminal after D forfeit", 30000, "S9-battle1-terminal", function () {',
  '    const rows = iterRows(a.conn, "my_battle").filter(function (r) { return String(r.battleId) === String(b1.battleId); });',
  '    return rows.length > 0 && rows[0].state.outcome.tag !== "Ongoing" ? rows[0] : null;',
  '  });',
  '  emit("S9-battle1-terminal", true, { outcome: b1t.state.outcome.tag });',
  '  const d2 = await connectOnce(jwtD);',
  '  await applied(d2.conn, ["SELECT * FROM my_account", "SELECT * FROM my_battle", "SELECT * FROM my_monster_pub", "SELECT * FROM battle_challenge"]);',
  '  const dRejoin = await tryReducer(d2.conn.reducers.joinGame({ name: "dave s9" }));',
  '  emit("S9-D-rejoin", dRejoin.ok, dRejoin);',
  '  emit("S9-presence-ready", true, { a: a.identity, d: d2.identity, battle1Id: String(b1.battleId), monsterId: String(aMonId) });',
  '  await waitGo(1, 90000);',
  '  // 20r-d (ADR-0254): the post-evolve reveal queue, proven ORGANICALLY. The',
  '  // go-1 seed gave this monster 150 Fire essence and a Devoted Trust ratio,',
  '  // so content edge 2 (species 1 -> 5 Embersworn, min_level 1) is now the',
  '  // ONLY satisfiable edge out of species 1 — the other two need level 20,',
  '  // which would silence zone 0 and starve the wild encounter below. Species',
  '  // 5 has no outgoing edge and the transform zeroes essence, so the chain',
  '  // applies EXACTLY one step, the queue holds exactly one entry, and no',
  '  // auto-evolution can fire later from the movement tail. It runs BEFORE the',
  '  // trade and the wild battle: evolve is battle- and trade-escrow guarded,',
  '  // and both of those open below. The view rides the ONE subscribe list',
  '  // above — a SECOND subscribe() call on the same connection is an',
  '  // additional subscription, not a wider one.',
  '  const evo = await tryReducer(a.conn.reducers.evolve({ monsterId: aMonId, toSpecies: 5 }));',
  '  if (!evo.ok) bail("S9-evolve-notice", "evolve rejected: " + evo.err);',
  '  const notice = await pollFor("pending evolution notice on A", 20000, "S9-evolve-notice", function () {',
  '    const rows = iterRows(a.conn, "my_pending_evolution_notices").filter(function (r) { return stripHexS9(r.ownerIdentity.toHexString()) === stripHexS9(a.identity); });',
  '    return rows.length > 0 && rows[0].entries.length >= 1 ? rows[0] : null;',
  '  });',
  '  emit("S9-evolve-notice", true, { entries: notice.entries.length });',
  '  // The trade leg is a face-to-face SESSION: A opens one with d2, then sets a',
  '  // non-empty own side (the one party monster + 5 coins of the go-1 wallet).',
  '  // It is NEVER confirmed: an unconfirmed side locks nothing, so challenge2 and',
  '  // the wild battle below still take the same monster.',
  '  // RANGE: open_trade_session needs both characters in one zone within',
  '  // Manhattan 2. join_game puts a first character on the zone-0 spawn tile and a',
  '  // returning one where its last character stood; D never moved, so the D',
  '  // disconnect above saved the spawn tile and the d2 rejoin stands there; A joined',
  '  // at S9-A-join and has queued no move yet (the first enqueueMove is after',
  '  // challenge2). So A and d2 share the spawn tile.',
  '  // A refusal (out of range, wrong zone and a missing character are one error',
  '  // string) is emitted ok:false WITH its text and the flow goes on, so the',
  '  // strict milestone verdict reports that text instead of a later stall.',
  '  const trOpen = await tryReducer(a.conn.reducers.openTradeSession({ partner: d2.idObj }));',
  '  const isOurSession = function (r) { return stripHexS9(r.opener.toHexString()) === stripHexS9(a.identity) && stripHexS9(r.partner.toHexString()) === stripHexS9(d2.identity); };',
  '  let trSession = null;',
  '  let trLanded = null;',
  '  let trErr = trOpen.ok ? null : "open_trade_session refused: " + trOpen.err;',
  '  if (trOpen.ok) {',
  '    const t0s = Date.now();',
  '    while (trSession === null && Date.now() - t0s < 20000) {',
  '      const rows = iterRows(a.conn, "my_trade_session").filter(isOurSession);',
  '      if (rows.length > 0) trSession = rows[0]; else await sleep(600);',
  '    }',
  '    if (trSession === null) trErr = "open_trade_session returned Ok but no my_trade_session row A->d2 appeared within 20000ms";',
  '  }',
  '  if (trSession !== null) {',
  '    const trSet = await tryReducer(a.conn.reducers.setTradeOffer({ sessionId: trSession.sessionId, monsterIds: [aMonId], items: [], currency: 5n }));',
  '    if (!trSet.ok) trErr = "set_trade_offer refused: " + trSet.err;',
  '    else {',
  '      const t0o = Date.now();',
  '      while (trLanded === null && Date.now() - t0o < 20000) {',
  '        const rows = iterRows(a.conn, "my_trade_session").filter(function (r) { return String(r.sessionId) === String(trSession.sessionId) && isOurSession(r); });',
  '        const o = rows.length > 0 ? rows[0].openerOffer : null;',
  '        if (o !== null && o.monsterIds.length === 1 && String(o.monsterIds[0]) === String(aMonId) && String(o.currency) === "5" && rows[0].openerConfirmed === false && rows[0].partnerConfirmed === false) trLanded = rows[0]; else await sleep(600);',
  '      }',
  '      if (trLanded === null) trErr = "set_trade_offer returned Ok but the offer (monster " + String(aMonId) + " + 5 coins, unconfirmed) never showed on my_trade_session within 20000ms";',
  '    }',
  '  }',
  '  emit("S9-trade-open", trLanded !== null, { err: trErr, sessionId: trSession === null ? null : String(trSession.sessionId), revision: trLanded === null ? null : String(trLanded.revision) });',
  '  const ch2 = await tryReducer(a.conn.reducers.challengePvp({ target: d2.idObj, partyIds: [aMonId] }));',
  '  emit("S9-challenge2-pending", ch2.ok, ch2);',
  '  let seq = 1;',
  '  async function stepDir(dir) {',
  '    const r = await tryReducer(a.conn.reducers.enqueueMove({ input: { tag: "Step", value: { tag: dir } }, seq: BigInt(seq) }));',
  '    seq = seq + 1;',
  '    return r;',
  '  }',
  '  await stepDir("South");',
  '  await sleep(260);',
  '  let wild = null;',
  '  // The walk advances only on a step the server accepted: a refused step is',
  '  // never applied, so repeating its direction keeps the walk on the grass.',
  '  let walked = 0;',
  '  let refused = 0;',
  '  let lastRefusal = null;',
  '  for (let i = 0; i < 80 && wild === null; i++) {',
  '    const moved = await stepDir(s9ShuttleDir(walked));',
  '    if (moved.ok) { walked = walked + 1; } else { refused = refused + 1; lastRefusal = moved.err; }',
  '    await sleep(240);',
  '    const rows = iterRows(a.conn, "my_battle").filter(function (r) { return r.state.outcome.tag === "Ongoing" && stripHexS9(r.opponentIdentity.toHexString()) === "0".repeat(64); });',
  '    if (rows.length > 0) wild = rows[0];',
  '  }',
  '  if (wild === null) bail("S9-wild-live", "no wild encounter within 80 shuttle steps over zone-0 grass (rate 200/1000 per grass step; " + refused + " refused, last refusal: " + lastRefusal + ")");',
  '  // bt-16 (BT16.3): the grass now opens a TACTICAL wild battle — its anchor',
  '  // above AND its my_tactical_battle row (the same battle id; the view rides',
  '  // the one subscribe list above). The kind tag is the verdict-side oracle.',
  '  const wildTactical = await pollFor("tactical row of the wild battle on A", 20000, "S9-wild-live", function () {',
  '    const rows = iterRows(a.conn, "my_tactical_battle").filter(function (r) { return String(r.battleId) === String(wild.battleId); });',
  '    return rows.length > 0 ? rows[0] : null;',
  '  });',
  '  emit("S9-wild-live", true, { battleId: String(wild.battleId), tactical: true, kind: wildTactical.kind.tag });',
  '  emit("S9-seed-ready", true, { wildBattleId: String(wild.battleId) });',
  '  // bt-7: the pre-cascade snapshot is ~75 sequential CLI queries (the ten',
  '  // tactical tables added ~15); 120 s expired mid-snapshot twice, measured.',
  '  await waitGo(2, 300000);',
  '  const exq = await tryReducer(a.conn.reducers.requestDataExport());',
  '  if (!exq.ok) bail("S9-export-chunks", "requestDataExport rejected: " + exq.err);',
  '  let chunkRowsS9 = [];',
  '  {',
  '    let prevCount = -1;',
  '    let stable = 0;',
  '    const t0e = Date.now();',
  '    for (;;) {',
  '      const rs = iterRows(a.conn, "my_export_bundle");',
  '      if (rs.length > 0 && rs.length === prevCount) {',
  '        stable = stable + 1;',
  '        if (stable >= 2) { chunkRowsS9 = rs; break; }',
  '      } else {',
  '        stable = 0;',
  '      }',
  '      prevCount = rs.length;',
  '      if (Date.now() - t0e > 45000) bail("S9-export-chunks", "export chunks never stabilized (last count " + rs.length + ")");',
  '      await sleep(700);',
  '    }',
  '  }',
  '  function chunkDigest(r) {',
  '    let rows = -1;',
  '    let seedField = false;',
  '    try {',
  '      const parsed = JSON.parse(r.payloadJson);',
  '      // ADR-0226 payload shape: {"table": <name>, "rows": [...]} — a table',
  '      // field that disagrees with the table_name column is a malformed export.',
  '      if (parsed !== null && typeof parsed === "object" && parsed.table === r.tableName && Array.isArray(parsed.rows)) {',
  '        rows = parsed.rows.length;',
  '        for (const row of parsed.rows) {',
  '          if (row !== null && typeof row === "object" && Object.prototype.hasOwnProperty.call(row, "seed")) seedField = true;',
  '        }',
  '      }',
  '    } catch (ignored) {',
  '      rows = -1;',
  '    }',
  '    return { t: r.tableName, i: r.chunkIndex, n: r.totalChunks, req: String(r.requestId), rows: rows, seedField: seedField };',
  '  }',
  '  emit("S9-export-chunks", true, { chunks: chunkRowsS9.map(chunkDigest) });',
  '  const t0d = Date.now();',
  '  const del1 = await tryReducer(a.conn.reducers.deleteAccount());',
  '  await pollFor("PendingDeletion after delete", 15000, "S9-delete", function () {',
  '    const rs = accountRows(a.conn);',
  '    return rs.length > 0 && rs[0].status.tag === "PendingDeletion" ? rs[0] : null;',
  '  });',
  '  emit("S9-delete", del1.ok, { err: del1.err });',
  '  const exr = await tryReducer(a.conn.reducers.requestDataExport());',
  '  emit("S9-export-reject", exr.ok === false && String(exr.err).indexOf(ERR_EXPORT) !== -1, { err: exr.err });',
  '  const can = await tryReducer(a.conn.reducers.cancelAccountDeletion());',
  '  const cancelElapsed = Date.now() - t0d;',
  '  if (cancelElapsed >= 10000) bail("S9-cancel", "grace-margin: delete->cancel took " + cancelElapsed + "ms (>= 10s of the 15s window) — first-window race; the box is too slow for this leg");',
  '  await pollFor("Active after cancel", 15000, "S9-cancel", function () {',
  '    const rs = accountRows(a.conn);',
  '    const r = rs.length > 0 ? rs[0] : null;',
  '    return r !== null && r.status.tag === "Active" && (r.terminalAtMs === null || r.terminalAtMs === undefined) && (r.deletionRequestedAtMs === null || r.deletionRequestedAtMs === undefined) ? r : null;',
  '  });',
  '  emit("S9-cancel", can.ok === true, { err: can.err, elapsedMs: cancelElapsed });',
  '  emit("S9-cancel-done", true, {});',
  '  await waitGo(3, 90000);',
  '  const del2 = await tryReducer(a.conn.reducers.deleteAccount());',
  '  await pollFor("PendingDeletion after redelete", 15000, "S9-redelete", function () {',
  '    const rs = accountRows(a.conn);',
  '    return rs.length > 0 && rs[0].status.tag === "PendingDeletion" ? rs[0] : null;',
  '  });',
  '  emit("S9-redelete", del2.ok, { err: del2.err });',
  '  emit("S9-redelete-done", true, {});',
  '  await waitGo(4, 90000);',
  '  const term = await pollFor("terminal marker via my_account", 120000, "S9-terminal-seen", function () {',
  '    const rs = accountRows(a.conn);',
  '    return rs.length > 0 && rs[0].terminalAtMs !== null && rs[0].terminalAtMs !== undefined ? rs[0] : null;',
  '  });',
  '  emit("S9-terminal-seen", true, { terminal: String(term.terminalAtMs), requested: String(term.deletionRequestedAtMs) });',
  '  const lc = await tryReducer(a.conn.reducers.cancelAccountDeletion());',
  '  emit("S9-late-cancel", lc.ok === false && lc.err === ERR_TERMINAL, { err: lc.err });',
  '  const lx = await tryReducer(a.conn.reducers.requestDataExport());',
  '  emit("S9-late-export", lx.ok === false && String(lx.err).indexOf(ERR_EXPORT) !== -1, { err: lx.err });',
  '  emit("S9-cascade-done", true, {});',
  '  // bt-7: the post-cascade snapshot grew by the same ~15 queries.',
  '  await waitGo(5, 300000);',
  '  const dAcct = accountRows(d2.conn);',
  '  emit("S9-D-still-active", dAcct.length === 1 && dAcct[0].status.tag === "Active" && (dAcct[0].terminalAtMs === null || dAcct[0].terminalAtMs === undefined), { rows: dAcct.length });',
  '  emit("S9-done", true, {});',
  '',
  '  clearTimeout(killer);',
  '  emit("done", true, {});',
  '  try { a.conn.disconnect(); } catch (ignored) {}',
  '  try { c.conn.disconnect(); } catch (ignored) {}',
  '  try { d2.conn.disconnect(); } catch (ignored) {}',
  '  process.exit(0);',
  '} catch (e) {',
  '  bail("flow", e);',
  '}',
  '',
].join('\n');

// Process probes for decideOrphanSweep: null when the process cannot be read.
export function probeAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    return e.code === 'EPERM' ? true : null;
  }
}

export function probeCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
  } catch {
    return null;
  }
}

// A previous run of this checkout that was hard-killed (CI cancellation, SIGKILL) leaves its
// spacetime child holding a port. The marker is removed in this eval's `finally`, so a marker found
// at startup is either that crash or a run of this checkout still in flight; decideOrphanSweep
// tells them apart. Throws on a live run; otherwise removes the marker. A marker naming this
// process as its runner is stale (its pid was reused), never a live sibling.
export function sweepOrphan(markerFile) {
  if (!existsSync(markerFile)) return 'no marker';
  const marker = parseMarker(readFileSync(markerFile, 'utf8'));
  const alive = (pid) => (pid === process.pid ? false : probeAlive(pid));
  const d = decideOrphanSweep(marker, { alive, cmdline: probeCmdline });
  if (d.action === 'refuse') throw new Error(`${d.note}; marker ${markerFile}`);
  let note = marker ? d.note : 'unreadable marker removed';
  if (d.action === 'kill') {
    try {
      process.kill(d.pid, 'SIGKILL');
      note = `killed orphan host pid ${d.pid}`;
    } catch {
      note = `orphan host pid ${d.pid} already gone`;
    }
  }
  try {
    unlinkSync(markerFile);
  } catch {
    /* already gone */
  }
  return note;
}

async function waitForHost(url, tries, intervalMs) {
  for (let i = 0; i < tries; i++) {
    try {
      await fetch(url + '/');
      return true;
    } catch {
      await sleep(intervalMs);
    }
  }
  return false;
}

// The CLI prints an UNSTABLE banner on stderr; only stdout is parsed. Every
// query's raw output is recorded into `rawSink` so a server-truth failure can be
// told apart from a table-format surprise without re-running the whole rig.
function sqlTable(cliConfig, dbUrl, query, rawSink) {
  const res = run('spacetime', spacetimeArgs(cliConfig, ['sql', '-s', dbUrl, DB_NAME, query]), {
    timeout: 60_000,
  });
  if (!res.ok) throw new Error(`sql failed (${query}): ${res.stderr}`);
  rawSink.push(`${query} => ${res.stdout.trim().replace(/\s+/g, ' ').slice(0, 240)}`);
  return parseSqlOutput(res.stdout).rows;
}

// The row count of `table` on database `db`, read as the owner. Awaited, so the
// issuer stub in this process keeps serving the host meanwhile.
async function sqlCountIn(cliConfig, dbUrl, db, table) {
  const query = 'SELECT COUNT(*) AS n FROM ' + table;
  const res = await runAsync(
    'spacetime',
    spacetimeArgs(cliConfig, ['sql', '--format', 'json', '-s', dbUrl, db, query]),
    { timeout: 150_000 },
  );
  if (!res.ok) throw new Error(`sql failed on ${db} (${query}): ${res.stderr}`);
  return countFromRows(decodeSqlJson(res.stdout));
}

// `reducer` with the JSON array `args` over the host's HTTP call route, with
// `bearer` as the connection's token. A reducer Err answers 530 with the error
// text as the whole body. A fetch that throws throws here.
async function callReducer(dbUrl, db, reducer, bearer, args) {
  const res = await fetch(dbUrl + '/v1/database/' + db + '/call/' + reducer, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  return { status: res.status, body: await res.text() };
}

// `join_game` as `Ada` with `bearer` as the connection's token.
async function callJoinGame(dbUrl, db, bearer) {
  return callReducer(dbUrl, db, 'join_game', bearer, ['Ada']);
}

// `query` over the host's HTTP SQL route, with `bearer` as the connection's token.
async function querySql(dbUrl, db, bearer, query) {
  const res = await fetch(dbUrl + '/v1/database/' + db + '/sql', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer },
    body: query,
  });
  return { status: res.status, body: await res.text() };
}

// A token the host mints for a new identity of its own (no login issuer).
async function hostMintedToken(dbUrl) {
  const res = await fetch(dbUrl + '/v1/identity', { method: 'POST' });
  if (!res.ok) throw new Error(`POST /v1/identity answered ${res.status}`);
  const reply = await res.json();
  if (!reply || typeof reply.token !== 'string' || reply.token === '') {
    throw new Error('POST /v1/identity returned no token: ' + JSON.stringify(reply));
  }
  return reply.token;
}

// Reads the profile section of the wasm a build just wrote and requires it to
// describe that build, so the section follows the features each build was made
// with rather than one fixed profile. Throws `[acs6/profile] <label>: …`.
// Returns the parsed section.
function requireArtefactProfile(repoRoot, wasmPath, label, want) {
  const justfile = path.join(repoRoot, 'justfile');
  const read = run('just', ['--justfile', justfile, 'module-profile', wasmPath], {
    timeout: 60_000,
  });
  if (!read.ok) {
    throw new Error(`[acs6/profile] ${label}: just module-profile failed: ${read.stderr}`);
  }
  const section = parseBuildProfile(read.stdout);
  const check = checkArtefactProfile(section, want);
  if (!check.ok) {
    throw new Error(
      `[acs6/profile] ${label}: ${check.reason} :: section ${JSON.stringify(read.stdout)}`,
    );
  }
  return section;
}

// Sends the two tokens, alike but for subject and audience, to database `db`: the one of
// another audience to the call and sql routes, with the row counts read around both, then the
// listed one to the sql route with the same query. Throws the failed verdict. Returns the
// audience token of the pass detail.
async function requireAudienceRefusals({ cliConfig, dbUrl, db, wrongAudience, listedAudience }) {
  const query = 'SELECT * FROM module_info';
  const counts = async () => ({
    account: await sqlCountIn(cliConfig, dbUrl, db, 'account'),
    player: await sqlCountIn(cliConfig, dbUrl, db, 'player'),
  });
  const before = await counts();
  const call = await callJoinGame(dbUrl, db, wrongAudience);
  const sql = await querySql(dbUrl, db, wrongAudience, query);
  const after = await counts();
  const control = await querySql(dbUrl, db, listedAudience, query);
  const expectedError = ERR_UNRECOGNIZED_AUDIENCE_E2E;
  const verdict = checkAudienceRefusals({ expectedError, call, sql, control, before, after });
  if (!verdict.ok) throw new Error(verdict.reason);
  return 'HTTP-AUDIENCE-VERIFIED(' + verdict.detail + ')';
}

// The enforcing side, on the same host before the driver starts: a dev-enforcing
// build of the patched copy refuses an anonymous caller, a stub token without the
// claim and one naming another entitlement, and admits the entitled stub token,
// while an entitled token minted for another audience is refused at connect on the
// call and sql routes; then the official artefact `just release-module official`
// builds is read back, hashed and published, and refuses the anonymous and the
// entitled stub token alike; then a build of the patched copy that names no cargo
// feature carries the `default` profile (enforcing, no dev reducers, no login
// issuer) and, on a database of its own, refuses the anonymous and the entitled
// stub token at the join and refuses the anonymous caller's unbind because it names
// no account service. Returns the ownership tokens the pass detail begins with, then
// the no-feature token, then the audience token.
async function runOwnershipPhase({ repoRoot, tmp, targetDir, wasm, dbUrl, stub, cliConfig }) {
  // a. The dev-enforcing build overwrites the wasm the first publish used.
  const enforcingBuild = run(
    'cargo',
    [
      'build',
      '-p',
      'monster-realm-module',
      '--release',
      '--target',
      'wasm32-unknown-unknown',
      '--no-default-features',
      '--features',
      'dev_issuers',
    ],
    { cwd: tmp, env: { ...process.env, CARGO_TARGET_DIR: targetDir }, timeout: 900_000 },
  );
  if (!enforcingBuild.ok) {
    throw new Error(
      `[acs6] cargo build of the dev-enforcing module failed: ${enforcingBuild.stderr}`,
    );
  }
  // The dev-enforcing wasm names its own profile: enforcing, no dev reducers,
  // trusting the stub issuer the copy was patched to and the hosted dev issuer.
  requireArtefactProfile(repoRoot, wasm, 'dev-enforcing build', {
    profile: 'dev-enforcing',
    enforcesOwnership: true,
    devReducers: false,
    loginIssuers: [stub.iss1, HOSTED_DEV_ISSUER],
  });
  const enforcingPublish = run(
    'spacetime',
    spacetimeArgs(cliConfig, [
      'publish',
      '-s',
      dbUrl,
      '--bin-path',
      wasm,
      '--delete-data',
      '-y',
      ENFORCING_DB_NAME,
    ]),
    { timeout: 300_000 },
  );
  if (!enforcingPublish.ok) {
    throw new Error(
      `[acs6] publish of the dev-enforcing module failed: ${enforcingPublish.stderr}`,
    );
  }

  // b. The tokens.
  const aud = [E2E_CLIENT_ID];
  const baseGame = { mr_ent: ['base-game'] };
  const entitled = await mintJwt(stub.k1, 'e2e-k1', stub.iss1, 'acs6-entitled', aud, baseGame);
  // `entitled` but for its subject and its audience, so only the audience can refuse it.
  const wrongAudience = await mintJwt(
    stub.k1,
    'e2e-k1',
    stub.iss1,
    'acs6-wrong-audience',
    [WRONG_AUDIENCE],
    baseGame,
  );
  const noClaim = await mintJwt(stub.k1, 'e2e-k1', stub.iss1, 'acs6-no-claim', aud);
  const otherClaim = await mintJwt(stub.k1, 'e2e-k1', stub.iss1, 'acs6-other-claim', aud, {
    mr_ent: ['soundtrack'],
  });
  const anon = await hostMintedToken(dbUrl);

  // c, d. The dev-enforcing database.
  const enforcing = {};
  enforcing.anon = await callJoinGame(dbUrl, ENFORCING_DB_NAME, anon);
  enforcing.noClaim = await callJoinGame(dbUrl, ENFORCING_DB_NAME, noClaim);
  enforcing.otherClaim = await callJoinGame(dbUrl, ENFORCING_DB_NAME, otherClaim);
  // Before `countsBefore`, whose zero handles and monsters cover these requests too:
  // a `player` row is deleted at disconnect, those two stay.
  const audienceToken = await requireAudienceRefusals({
    cliConfig,
    dbUrl,
    db: ENFORCING_DB_NAME,
    wrongAudience,
    listedAudience: entitled,
  });
  enforcing.countsBefore = {
    monster: await sqlCountIn(cliConfig, dbUrl, ENFORCING_DB_NAME, 'monster'),
    player_handle: await sqlCountIn(cliConfig, dbUrl, ENFORCING_DB_NAME, 'player_handle'),
  };
  enforcing.entitled = await callJoinGame(dbUrl, ENFORCING_DB_NAME, entitled);
  enforcing.countsAfter = {
    monster: await sqlCountIn(cliConfig, dbUrl, ENFORCING_DB_NAME, 'monster'),
    player_handle: await sqlCountIn(cliConfig, dbUrl, ENFORCING_DB_NAME, 'player_handle'),
  };

  // e. The official artefact, through the recipe that ships modules.
  const justfile = path.join(repoRoot, 'justfile');
  const release = run(
    'just',
    ['--justfile', justfile, '--working-directory', tmp, 'release-module', 'official'],
    { env: { ...process.env, CARGO_TARGET_DIR: targetDir }, timeout: 900_000 },
  );
  if (!release.ok) throw new Error(`[acs6] just release-module official failed: ${release.stderr}`);
  const line = parseReleaseLine(release.stdout, 'official');
  if (!line.ok) throw new Error(line.reason);
  if (!existsSync(line.path))
    throw new Error(`[acs6] the release artefact is missing: ${line.path}`);
  const recomputed = createHash('sha256').update(readFileSync(line.path)).digest('hex');
  if (recomputed !== line.sha256) {
    throw new Error(
      `[acs6] the artefact hashes to ${recomputed}, the recipe printed ${line.sha256}`,
    );
  }
  const profileRead = run('just', ['--justfile', justfile, 'module-profile', line.path], {
    timeout: 120_000,
  });
  if (!profileRead.ok) throw new Error(`[acs6] just module-profile failed: ${profileRead.stderr}`);
  const parsed = parseBuildProfile(profileRead.stdout);
  const releaseCheck = checkReleaseProfile(parsed, {
    want: 'official',
    devIssuers: [stub.iss1, HOSTED_DEV_ISSUER],
    productionIssuer: PRODUCTION_LOGIN_ISSUER,
  });
  if (!releaseCheck.ok) {
    throw new Error(releaseCheck.reason + ' :: section ' + JSON.stringify(profileRead.stdout));
  }

  // f. The official database.
  const officialPublish = run(
    'spacetime',
    spacetimeArgs(cliConfig, [
      'publish',
      '-s',
      dbUrl,
      '--bin-path',
      line.path,
      '--delete-data',
      '-y',
      OFFICIAL_DB_NAME,
    ]),
    { timeout: 300_000 },
  );
  if (!officialPublish.ok) {
    throw new Error(`[acs6] publish of the official artefact failed: ${officialPublish.stderr}`);
  }
  const official = {};
  official.anon = await callJoinGame(dbUrl, OFFICIAL_DB_NAME, anon);
  official.entitled = await callJoinGame(dbUrl, OFFICIAL_DB_NAME, entitled);
  official.counts = {
    monster: await sqlCountIn(cliConfig, dbUrl, OFFICIAL_DB_NAME, 'monster'),
    player_handle: await sqlCountIn(cliConfig, dbUrl, OFFICIAL_DB_NAME, 'player_handle'),
    account: await sqlCountIn(cliConfig, dbUrl, OFFICIAL_DB_NAME, 'account'),
  };

  // The build that names no feature, after every other publish of the copy's
  // wasm path: it overwrites that path and is published at once.
  const noFeatureBuild = run(
    'cargo',
    ['build', '-p', 'monster-realm-module', '--release', '--target', 'wasm32-unknown-unknown'],
    { cwd: tmp, env: { ...process.env, CARGO_TARGET_DIR: targetDir }, timeout: 900_000 },
  );
  if (!noFeatureBuild.ok) {
    throw new Error(
      `[no-feature] cargo build with no feature named failed: ${noFeatureBuild.stderr}`,
    );
  }
  // It enforces ownership, carries no dev reducers and trusts no login issuer.
  const noFeature = requireArtefactProfile(repoRoot, wasm, 'no-feature build', {
    profile: 'default',
    enforcesOwnership: true,
    devReducers: false,
    loginIssuers: [],
  });
  const noFeaturePublish = run(
    'spacetime',
    spacetimeArgs(cliConfig, [
      'publish',
      '-s',
      dbUrl,
      '--bin-path',
      wasm,
      '--delete-data',
      '-y',
      NO_FEATURE_DB_NAME,
    ]),
    { timeout: 300_000 },
  );
  if (!noFeaturePublish.ok) {
    throw new Error(
      `[no-feature] publish of the no-feature build failed: ${noFeaturePublish.stderr}`,
    );
  }
  // The anonymous and the entitled stub token are refused at the join, and the
  // anonymous caller's unbind is refused because the build names no account
  // service: a build that names one answers Ok to a caller holding no account.
  const noFeatureCalls = [
    {
      name: 'anon',
      label: 'join_game, anonymous',
      reply: await callJoinGame(dbUrl, NO_FEATURE_DB_NAME, anon),
      want: ERR_OWNERSHIP_REQUIRED_E2E,
    },
    {
      name: 'entitled',
      label: 'join_game, an entitled stub-issuer token',
      reply: await callJoinGame(dbUrl, NO_FEATURE_DB_NAME, entitled),
      want: ERR_OWNERSHIP_REQUIRED_E2E,
    },
    {
      name: 'unbind',
      label: 'unbind_world_account, anonymous',
      reply: await callReducer(dbUrl, NO_FEATURE_DB_NAME, 'unbind_world_account', anon, []),
      want: 'this server takes no world binding',
    },
  ];
  const noFeatureAnswers = [];
  for (const { name, label, reply, want } of noFeatureCalls) {
    if (reply.status !== 530 || reply.body !== want) {
      throw new Error(
        `[no-feature/refusals] ${label}: expected 530 ${JSON.stringify(want)}, got ` +
          `${reply.status} ${JSON.stringify(reply.body)}`,
      );
    }
    noFeatureAnswers.push(name + '=refused');
  }
  const noFeatureToken =
    'NO-FEATURE-BUILD-VERIFIED(profile=' +
    noFeature.profile +
    ' enforces_ownership=' +
    noFeature.enforcesOwnership +
    ' dev_reducers=' +
    noFeature.devReducers +
    ' login_issuers=' +
    noFeature.loginIssuers.length +
    ' ' +
    noFeatureAnswers.join(' ') +
    ')';

  // g. The verdict.
  const refusals = checkOwnershipRefusals({
    expectedError: ERR_OWNERSHIP_REQUIRED_E2E,
    enforcing,
    official,
  });
  if (!refusals.ok) throw new Error(refusals.reason);
  // Every profile read throws on a mismatch, so reaching here means each of the
  // four artefacts (test, dev-enforcing, official, no-feature) carried its own
  // profile: the tokens formatAcs6Tokens renders (names beginning ACS6-) name the first
  // three, and the no-feature token (NO-FEATURE-BUILD-VERIFIED(...)) names the fourth.
  return [
    formatAcs6Tokens(parsed, line.sha256, refusals.detail, true),
    noFeatureToken,
    audienceToken,
  ].join(' ');
}

async function runLivePhase() {
  const repoRoot = process.cwd();
  const markerFile = accountE2eMarkerPath(realpathSync(repoRoot), os.tmpdir());
  const notes = [];
  notes.push(sweepOrphan(markerFile));

  const issuerPort = await reservePort();
  const stdbPort = await reservePort();
  if (issuerPort === stdbPort) throw new Error(`port reservation collided on ${issuerPort}`);
  const dbUrl = httpOrigin(stdbPort);

  let tmp = null;
  let markerOwned = false;
  let stub = null;
  let stdb = null;
  let driver = null;
  let stdbLog = '';

  try {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'mr-acct-e2e-'));
    const dataDir = stdbDataDir(tmp);
    const marker = {
      pid: process.pid,
      hostPid: null,
      dataDir,
      stdb: stdbPort,
      issuer: issuerPort,
      tmp,
    };
    // `wx`: a run of this checkout that started after the sweep above holds the marker; refuse.
    try {
      writeFileSync(markerFile, formatMarker(marker), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      throw new Error(`another account-e2e run of this checkout holds ${markerFile}`);
    }
    markerOwned = true;

    stub = await startIssuerStub(issuerPort);

    // --- patched workspace copy (spike S4) ---
    for (const member of [...WORKSPACE_MEMBERS, ...WORKSPACE_NON_MEMBER_DIRS]) {
      cpSync(path.join(repoRoot, member), path.join(tmp, member), {
        recursive: true,
        filter: (src) =>
          !src.includes(path.sep + 'target') && !src.includes(path.sep + 'node_modules'),
      });
    }
    for (const f of WORKSPACE_ROOT_FILES) {
      cpSync(path.join(repoRoot, f), path.join(tmp, f));
    }
    const accountsPath = path.join(tmp, 'server-module', 'src', 'accounts.rs');
    const original = readFileSync(accountsPath, 'utf8');
    // Both patchers THROW when their needle is absent (N4).
    const patched = patchAllowedAudience(patchAllowedIssuers(original, stub.iss1), E2E_CLIENT_ID);
    if (patched === original) throw new Error('patch was a no-op — refusing to publish (N4)');
    writeFileSync(accountsPath, patched);

    // M22-S9: compress the grace window + export chunk boundary
    // in the COPY so the real one-shot reaper and a real multi-chunk split run
    // inside the e2e. Both patchers throw on a missing/ambiguous needle.
    const deletionPath = path.join(tmp, 'game-core', 'src', 'accounts', 'deletion.rs');
    const deletionOrig = readFileSync(deletionPath, 'utf8');
    const deletionPatched = patchExportChunkRows(
      patchDeletionGrace(deletionOrig, E2E_GRACE_MS),
      E2E_CHUNK_ROWS,
    );
    if (deletionPatched === deletionOrig) {
      throw new Error('S9 grace/chunk patch was a no-op — refusing to publish (N4)');
    }
    writeFileSync(deletionPath, deletionPatched);

    // --- build + publish ---
    // The first build names `open_join`: the driver below joins anonymously on it.
    const targetDir = process.env.MR_ACCT_E2E_TARGET_DIR || path.join(repoRoot, 'target');
    const build = run(
      'cargo',
      [
        'build',
        '-p',
        'monster-realm-module',
        '--release',
        '--target',
        'wasm32-unknown-unknown',
        '--features',
        'open_join',
      ],
      { cwd: tmp, env: { ...process.env, CARGO_TARGET_DIR: targetDir }, timeout: 900_000 },
    );
    if (!build.ok) throw new Error(`cargo build of the patched module failed: ${build.stderr}`);
    const wasm = path.join(
      targetDir,
      'wasm32-unknown-unknown',
      'release',
      'monster_realm_module.wasm',
    );
    if (!existsSync(wasm)) throw new Error(`built wasm not found at ${wasm}`);
    // The wasm of the build that names `open_join` names its own profile: the
    // test build, not enforcing, no dev reducers, trusting the patched stub
    // issuer and the hosted dev issuer.
    requireArtefactProfile(repoRoot, wasm, 'test build', {
      profile: 'test',
      enforcesOwnership: false,
      devReducers: false,
      loginIssuers: [stub.iss1, HOSTED_DEV_ISSUER],
    });

    // The host starts on this run's own data directory, so it holds no earlier run's databases.
    // Every publish below still passes `--delete-data`, so none depends on that.
    stdb = spawn('spacetime', stdbStartArgs(stdbPort, dataDir), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (stdb.pid !== undefined) {
      writeFileSync(markerFile, formatMarker({ ...marker, hostPid: stdb.pid }));
    }
    stdb.stdout.on('data', (d) => {
      stdbLog = (stdbLog + d).slice(-4000);
    });
    stdb.stderr.on('data', (d) => {
      stdbLog = (stdbLog + d).slice(-4000);
    });
    if (!(await waitForHost(dbUrl, 120, 500))) {
      throw new Error(`spacetime did not become ready on ${stdbPort}; log tail: ${stdbLog}`);
    }
    const cliConfig = cliConfigPath(tmp);
    await localHostLogin({ server: dbUrl, configPath: cliConfig });
    const published = run(
      'spacetime',
      spacetimeArgs(cliConfig, [
        'publish',
        '-s',
        dbUrl,
        '--bin-path',
        wasm,
        '--delete-data',
        '-y',
        DB_NAME,
      ]),
      { timeout: 300_000 },
    );
    if (!published.ok) throw new Error(`publish failed: ${published.stderr}`);

    // --- the enforcing side (two more databases), before the driver starts ---
    const acs6Tokens = await runOwnershipPhase({
      repoRoot,
      tmp,
      targetDir,
      wasm,
      dbUrl,
      stub,
      cliConfig,
    });

    // --- driver ---
    const tsresolvePath = path.join(tmp, 'tsresolve.mjs');
    const registerPath = path.join(tmp, 'register.mjs');
    const driverPath = path.join(tmp, 'driver.mjs');
    writeFileSync(tsresolvePath, TSRESOLVE_SRC);
    writeFileSync(registerPath, registerSrc(tsresolvePath));
    writeFileSync(driverPath, DRIVER_SRC);

    const jwtA = await mintJwt(stub.k1, 'e2e-k1', stub.iss1, 'alice-e2e', [E2E_CLIENT_ID]);
    const jwtD = await mintJwt(stub.k1, 'e2e-k1', stub.iss1, 'dave-e2e', [E2E_CLIENT_ID]);
    const jwtC = await mintJwt(stub.k2, 'e2e-k2', stub.iss2, 'mallory-e2e', [E2E_CLIENT_ID]);
    // E: the CORRECT (patched) issuer + key, but an audience that is NOT the
    // patched ALLOWED_AUDIENCE. This exercises audience_allowed directly: today's
    // `.any()` membership check against the single patched entry has no match, so
    // client_connected returns Err (AUTH-3) and the host REFUSES the connection —
    // .onConnect never fires. The E-rejected milestone asserts that refusal. (The
    // deployment-time exact-equality tightening is 13r-c-2-gated and out of this
    // slice; the `.any()` check against a single entry already rejects a mismatch.)
    const jwtE = await mintJwt(stub.k1, 'e2e-k1', stub.iss1, 'erin-e2e', [WRONG_AUDIENCE]);

    const s9GoPrefix = path.join(tmp, 's9-go-');
    const clientDir = path.join(repoRoot, 'client');
    driver = spawn(process.execPath, ['--import', registerPath, driverPath], {
      cwd: clientDir,
      env: {
        ...process.env,
        MR_CLIENT_DIR: clientDir,
        MR_STDB_WS: wsOrigin(stdbPort),
        MR_DB: DB_NAME,
        MR_JWT_A: jwtA,
        MR_JWT_C: jwtC,
        MR_JWT_D: jwtD,
        MR_JWT_E: jwtE,
        MR_S9_GO: s9GoPrefix,
        MR_S9_ERR_EXPORT: ERR_EXPORT_PENDING_DELETION_E2E,
        MR_S9_ERR_TERMINAL: ERR_ALREADY_DELETED_E2E,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const drv = trackDriver(driver);

    // ---- M22-S9 orchestration — runs CONCURRENTLY with the driver.
    // The driver blocks on go-files at each sync point; this side watches the
    // milestone stream, executes the owner-SQL seeding/snapshots, and releases
    // it. All failures are captured into s9.error and re-thrown after exit so
    // teardown and milestone forensics still happen.
    const s9Sql = [];
    const s9T0 = Date.now();
    const s9G22Raw = [];
    // bt-7, measured: with the ten tactical tables the pre-cascade snapshot is
    // ~75 back-to-back CLI calls, and under that cadence the host's auth path
    // ("Getting validator for issuer" auth.spacetimedb.com) once
    // stalled for 62 s with no key fetch, then served every later call. A 60 s
    // per-call cap turned that stall into a SIGTERM/ETIMEDOUT failure four
    // runs out of four; the cap now clears it, and the error carries the spawn
    // status, signal, code and timing so a real rejection is never confused
    // with a stall.
    const SQL_CALL_TIMEOUT_MS = 150_000;
    const sqlJsonRows = async (query) => {
      const res = await runAsync(
        'spacetime',
        spacetimeArgs(cliConfig, ['sql', '--format', 'json', '-s', dbUrl, DB_NAME, query]),
        {
          timeout: SQL_CALL_TIMEOUT_MS,
        },
      );
      if (!res.ok)
        throw new Error(
          'sql-json failed (' +
            query +
            '): ' +
            res.stderr +
            ' :: stdout ' +
            res.stdout.slice(-300) +
            ' :: status ' +
            res.status +
            ' signal ' +
            res.signal +
            ' code ' +
            res.code +
            ' :: seq ' +
            s9Sql.length +
            ' at +' +
            (Date.now() - s9T0) +
            'ms',
        );
      s9Sql.push(
        '+' +
          (Date.now() - s9T0) +
          'ms ' +
          query +
          ' => ' +
          res.stdout.trim().replace(/\s+/g, ' ').slice(0, 500),
      );
      return decodeSqlJson(res.stdout);
    };
    const sqlDml = async (stmt) => {
      const res = await runAsync(
        'spacetime',
        spacetimeArgs(cliConfig, ['sql', '-s', dbUrl, DB_NAME, stmt]),
        {
          timeout: SQL_CALL_TIMEOUT_MS,
        },
      );
      if (!res.ok) throw new Error('sql-dml failed (' + stmt.slice(0, 120) + '): ' + res.stderr);
    };
    const cnt = async (q) => countFromRows(await sqlJsonRows(q));
    const writeGo = (n) => writeFileSync(s9GoPrefix + n, '1');
    const s9 = {
      pre: null,
      post: null,
      censusCancel: null,
      censusRedelete: null,
      error: null,
      refs: null,
      g22Tables: null,
    };
    const takeS9Snapshot = async (entries, phase) => {
      const refs = s9.refs;
      const aCounts = {};
      const viaJoin = {};
      // bt-7: every tactical row hangs off a battle the subject is a side of,
      // and the subject's battles are PINNED (battle1 + the wild battle) before
      // the pre pass, so both passes ask about the same rows.
      const tacticalReach = async (table) =>
        (await cnt('SELECT COUNT(*) AS n FROM ' + table + ' WHERE battle_id = ' + refs.battle1Id)) +
        (await cnt('SELECT COUNT(*) AS n FROM ' + table + ' WHERE battle_id = ' + refs.wildId));
      for (const e of entries) {
        if (e.policy !== 'Erase') continue;
        aCounts[e.table] = {};
        for (const c of e.cols) {
          if (S9_OPTION_IDENTITY_COLS.some(([t, col]) => t === e.table && col === c)) {
            // A sum-typed Option<Identity> column cannot be WHERE-matched on
            // this CLI (400, the account.claimed_from precedent); its erase
            // proof is reachability through the subject's pinned battles.
            aCounts[e.table][c] = await tacticalReach(e.table);
            continue;
          }
          aCounts[e.table][c] = await cnt(
            'SELECT COUNT(*) AS n FROM ' + e.table + ' WHERE ' + c + ' = ' + refs.aHex,
          );
        }
      }
      if (phase === 'pre') {
        // Pin every ViaJoin parent key NOW: the post pass must ask about the
        // SAME rows the pre pass saw, never re-derive from post-cascade state.
        const players = (await sqlJsonRows('SELECT identity, entity_id FROM player')).filter(
          (r) => identityCellHex(r.identity) === normHex(refs.aHex),
        );
        refs.entityId = players.length > 0 ? String(players[0].entity_id) : null;
        // A's sessions in either role (S9-trade-open opens exactly one, as
        // opener): their child rows are counted by these pinned ids both passes.
        const sessionIds = new Set();
        for (const col of ['opener', 'partner']) {
          const rows = await sqlJsonRows(
            'SELECT session_id FROM trade_session WHERE ' + col + ' = ' + refs.aHex,
          );
          for (const r of rows) sessionIds.add(String(r.session_id));
        }
        refs.sessionIds = [...sessionIds];
        refs.challengeIds = (
          await sqlJsonRows(
            'SELECT challenge_id FROM battle_challenge WHERE challenger = ' + refs.aHex,
          )
        ).map((r) => String(r.challenge_id));
        const b1 = await sqlJsonRows(
          'SELECT player_identity, opponent_identity FROM battle WHERE battle_id = ' +
            refs.battle1Id,
        );
        if (b1.length !== 1) throw new Error('[s9/snapshot] battle1 row not found at pre-snapshot');
        refs.b1Sides = {
          p: identityCellHex(b1[0].player_identity),
          o: identityCellHex(b1[0].opponent_identity),
        };
      }
      viaJoin.character =
        refs.entityId === null
          ? 0
          : await cnt('SELECT COUNT(*) AS n FROM character WHERE entity_id = ' + refs.entityId);
      // join_game creates the intent row beside the character, so this is
      // non-zero at the pre-cascade snapshot whenever the character's count is.
      viaJoin.move_intent =
        refs.entityId === null
          ? 0
          : await cnt('SELECT COUNT(*) AS n FROM move_intent WHERE entity_id = ' + refs.entityId);
      for (const t of [
        'battle_tactical',
        'battle_secret',
        'battle_wild_unit',
        'battle_event',
        // bt-8: the three schedule tables are ViaJoin(battle) too (battle_id column).
        'tactical_deadline_sched',
        'tactical_advance_sched',
        'battle_gc_sched',
      ]) {
        viaJoin[t] = await tacticalReach(t);
      }
      let chalSched = 0;
      for (const id of refs.challengeIds) {
        chalSched += await cnt(
          'SELECT COUNT(*) AS n FROM battle_challenge_reaper_schedule WHERE challenge_id = ' + id,
        );
      }
      viaJoin.battle_challenge_reaper_schedule = chalSched;
      for (const t of ['trade_session_snapshot', 'trade_session_reaper_schedule']) {
        let n = 0;
        for (const id of refs.sessionIds) {
          n += await cnt('SELECT COUNT(*) AS n FROM ' + t + ' WHERE session_id = ' + id);
        }
        viaJoin[t] = n;
      }
      const dCounts = {
        monster: await cnt('SELECT COUNT(*) AS n FROM monster WHERE owner_identity = ' + refs.dHex),
        monster_pub: await cnt(
          'SELECT COUNT(*) AS n FROM monster_pub WHERE owner_identity = ' + refs.dHex,
        ),
        inventory: await cnt(
          'SELECT COUNT(*) AS n FROM inventory WHERE owner_identity = ' + refs.dHex,
        ),
        wallet: await cnt(
          'SELECT COUNT(*) AS n FROM player_wallet WHERE owner_identity = ' + refs.dHex,
        ),
        playtest: await cnt(
          'SELECT COUNT(*) AS n FROM playtest_event WHERE identity = ' + refs.dHex,
        ),
        player: await cnt('SELECT COUNT(*) AS n FROM player WHERE identity = ' + refs.dHex),
        profile: await cnt('SELECT COUNT(*) AS n FROM profile WHERE identity = ' + refs.dHex),
      };
      const world = {
        species: await cnt('SELECT COUNT(*) AS n FROM species_row'),
        zones: await cnt('SELECT COUNT(*) AS n FROM zone_def'),
        config: await cnt('SELECT COUNT(*) AS n FROM config'),
      };
      const snap = { aCounts, viaJoin, dCounts, world };
      snap.battleSummary = { total: await cnt('SELECT COUNT(*) AS n FROM battle_summary') };
      if (phase === 'post') {
        snap.battleSummary.aRows =
          (await cnt(
            'SELECT COUNT(*) AS n FROM battle_summary WHERE player_identity = ' + refs.aHex,
          )) +
          (await cnt(
            'SELECT COUNT(*) AS n FROM battle_summary WHERE opponent_identity = ' + refs.aHex,
          ));
      }
      if (phase === 'pre') {
        const sqlCounts = {};
        for (const e of entries) {
          if (!e.exportable) continue;
          if (e.cols.length > 0) {
            let n = 0;
            for (const c of e.cols) {
              // `claimed_from` is the manifest's one Option<Identity> column;
              // 2.8.1 SQL cannot WHERE-match a sum-typed literal (probed 400).
              // A's own account row is counted via its plain `identity` column.
              if (e.table === 'account' && c === 'claimed_from') continue;
              n += await cnt(
                'SELECT COUNT(*) AS n FROM ' + e.table + ' WHERE ' + c + ' = ' + refs.aHex,
              );
            }
            // Per-column sums equal the row count only because this seed never
            // places A on both identity columns of one row (documented).
            sqlCounts[e.table] = n;
          } else {
            sqlCounts[e.table] = viaJoin[e.table] === undefined ? 0 : viaJoin[e.table];
          }
        }
        snap.sqlCounts = sqlCounts;
      }
      if (phase === 'post') {
        const acct = await sqlJsonRows(
          'SELECT auth_issuer, status, deletion_requested_at_ms, terminal_at_ms, claimed_from FROM account WHERE identity = ' +
            refs.aHex,
        );
        if (acct.length === 1) {
          const claimHex = optIdentityHex(acct[0].claimed_from);
          snap.account = {
            present: true,
            authIssuer: String(acct[0].auth_issuer),
            status: enumTagCell(acct[0].status, ['active', 'pendingDeletion']),
            requested: optI64Cell(acct[0].deletion_requested_at_ms),
            terminal: optI64Cell(acct[0].terminal_at_ms),
            claimRetained: claimHex !== null && claimHex === refs.bHex,
          };
        } else {
          snap.account = { present: false };
        }
        const pl = await sqlJsonRows('SELECT name FROM player WHERE identity = ' + refs.aHex);
        snap.player =
          pl.length === 1 ? { present: true, name: String(pl[0].name) } : { present: false };
        const pr = await sqlJsonRows('SELECT name FROM profile WHERE identity = ' + refs.aHex);
        snap.profile =
          pr.length === 1 ? { present: true, name: String(pr[0].name) } : { present: false };
        // sr-4b: the leaderboard membership and the profile identities it is derived from.
        const ltMembers = (await sqlJsonRows('SELECT identity FROM leaderboard_top')).map((r) =>
          identityCellHex(r.identity),
        );
        const profileIds = (await sqlJsonRows('SELECT identity FROM profile')).map((r) =>
          identityCellHex(r.identity),
        );
        snap.leaderboardTop = {
          members: ltMembers,
          profiles: profileIds,
          aMember: ltMembers.includes(normHex(refs.aHex)),
        };
        const b1 = await sqlJsonRows(
          'SELECT player_identity, opponent_identity FROM battle WHERE battle_id = ' +
            refs.battle1Id,
        );
        if (b1.length === 1) {
          const now = {
            p: identityCellHex(b1[0].player_identity),
            o: identityCellHex(b1[0].opponent_identity),
          };
          const was = refs.b1Sides;
          const aHexBare = normHex(refs.aHex);
          const aSideKey = was.p === aHexBare ? 'p' : was.o === aHexBare ? 'o' : null;
          const dSideKey = aSideKey === 'p' ? 'o' : 'p';
          const tomb = normHex(TOMBSTONE_IDENTITY_HEX_E2E);
          snap.battle1 = {
            present: true,
            aSideTombstoned: aSideKey !== null && now[aSideKey] === tomb,
            dSideIntact: aSideKey !== null && now[dSideKey] === was[dSideKey],
          };
        } else {
          snap.battle1 = { present: false };
        }
        // Diagnostic dump (cheap; lands in s9Sql for failure forensics).
        await sqlJsonRows('SELECT battle_id, player_identity, opponent_identity FROM battle');
        const dAcct = await sqlJsonRows(
          'SELECT status, terminal_at_ms FROM account WHERE identity = ' + refs.dHex,
        );
        snap.dAccountActive =
          dAcct.length === 1 &&
          enumTagCell(dAcct[0].status, ['active', 'pendingDeletion']) === 'active' &&
          optI64Cell(dAcct[0].terminal_at_ms) === null;
      }
      return snap;
    };
    const s9Orchestration = (async () => {
      try {
        const entries = parseManifestTranscription(M22S9_MANIFEST_TRANSCRIPTION);
        const evPresence = await waitDriverEvent(drv, 'S9-presence-ready', 300_000);
        const evB = findS9Event(drv.out(), 'B-connect');
        if (!evB)
          throw new Error(
            '[s9/orchestration] B-connect never observed (needed for the claim-provenance assert)',
          );
        s9.refs = {
          aHex: '0x' + normHex(evPresence.data.a),
          dHex: '0x' + normHex(evPresence.data.d),
          bHex: normHex(evB.data.identity),
          battle1Id: String(evPresence.data.battle1Id),
          aMonsterId: String(evPresence.data.monsterId),
          wildId: null,
          sessionIds: [],
          challengeIds: [],
          entityId: null,
          b1Sides: null,
        };
        // The G22 claim-flow truth must be read NOW (post-claim, pre-cascade):
        // after the S9 cascade the re-keyed monster is correctly ERASED, so a
        // post-exit read would fail the shipped G22 assertions for the wrong
        // reason. Captured with the same text-table reader G22 always used.
        s9.g22Tables = {
          account: sqlTable(
            cliConfig,
            dbUrl,
            'SELECT identity, claimed_from, claimed_at_ms FROM account',
            s9G22Raw,
          ),
          guestClaim: sqlTable(
            cliConfig,
            dbUrl,
            'SELECT guest_identity, code FROM guest_claim',
            s9G22Raw,
          ),
          monster: sqlTable(cliConfig, dbUrl, 'SELECT owner_identity FROM monster', s9G22Raw),
        };
        for (const stmt of buildSeedStatements(
          s9.refs.aHex,
          501,
          Date.now(),
          s9.refs.aMonsterId,
          s9.refs.battle1Id,
        ))
          await sqlDml(stmt);
        // `last_position` holds a row only while its owner has no character, and
        // the subject stays in the game through the cascade. Its `facing` column
        // is an enum, which SQL DML cannot INSERT (probed: 400), so the row is
        // written by a real disconnect and then re-owned: the module owner joins
        // and leaves over one CLI connection, which saves its position, and the
        // row's key is updated to the subject.
        const seedJoin = await runAsync(
          'spacetime',
          spacetimeArgs(cliConfig, ['call', '-s', dbUrl, DB_NAME, 'join_game', '"s9 seed"']),
          { timeout: SQL_CALL_TIMEOUT_MS },
        );
        if (!seedJoin.ok) throw new Error('[s9/seed-position] join_game: ' + seedJoin.stderr);
        const owner = await sqlJsonRows('SELECT owner_identity FROM config');
        if (owner.length !== 1) throw new Error('[s9/seed-position] config row not found');
        await sqlDml(
          'UPDATE last_position SET owner_identity = ' +
            s9.refs.aHex +
            ' WHERE owner_identity = 0x' +
            identityCellHex(owner[0].owner_identity),
        );
        writeGo(1);
        const evSeed = await waitDriverEvent(drv, 'S9-seed-ready', 240_000);
        s9.refs.wildId = String(evSeed.data.wildBattleId);
        s9.pre = await takeS9Snapshot(entries, 'pre');
        writeGo(2);
        await waitDriverEvent(drv, 'S9-cancel-done', 420_000);
        // export_bundle rows are created AFTER the go2 pre-snapshot (the export
        // is S9-11), so its honest pre-cascade count is sampled HERE — after the
        // export, before the cascade (the reaper fires 15 s after the REDELETE).
        s9.pre.aCounts.export_bundle = {
          owner_identity: await cnt(
            'SELECT COUNT(*) AS n FROM export_bundle WHERE owner_identity = ' + s9.refs.aHex,
          ),
        };
        s9.censusCancel = await cnt(
          'SELECT COUNT(*) AS n FROM account_deletion_reaper_schedule WHERE account_identity = ' +
            s9.refs.aHex,
        );
        writeGo(3);
        await waitDriverEvent(drv, 'S9-redelete-done', 120_000);
        s9.censusRedelete = await cnt(
          'SELECT COUNT(*) AS n FROM account_deletion_reaper_schedule WHERE account_identity = ' +
            s9.refs.aHex,
        );
        writeGo(4);
        await waitDriverEvent(drv, 'S9-cascade-done', 300_000);
        s9.post = await takeS9Snapshot(entries, 'post');
        writeGo(5);
      } catch (e) {
        s9.error = e;
        try {
          driver.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    })();
    const { code: exitCode, signal: exitSignal } = await new Promise((resolve) => {
      const watchdog = setTimeout(() => {
        try {
          driver.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        resolve({ code: 'watchdog-timeout', signal: 'SIGKILL' });
      }, 480_000);
      drv.whenEnded.then((end) => {
        clearTimeout(watchdog);
        resolve(end);
      });
    });

    const events = [];
    for (const line of drv.out().split('\n')) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        const ev = JSON.parse(t);
        if (ev && typeof ev.step === 'string') events.push(ev);
      } catch {
        /* not a milestone line */
      }
    }
    // The S9 orchestration's own failure is the ROOT CAUSE when the driver
    // stalls on a go-file — surface it before any milestone verdict can mask it.
    await s9Orchestration;
    if (s9.error) {
      throw new Error(
        'S9 orchestration failed: ' +
          (s9.error.message || String(s9.error)) +
          ' :: sql tail ' +
          s9Sql.slice(-6).join(' | '),
      );
    }
    const milestones = checkMilestones(events, { issuer: stub.iss1 });
    if (!milestones.ok) {
      throw new Error(
        `driver milestones: ${milestones.reason} ` +
          `(exit ${exitCode}, signal ${exitSignal}; ${driverReport(drv)})`,
      );
    }

    // --- host-side acceptance proof (F12) — pure fn ---
    const acceptance = checkHostSideAcceptance(stub.reqLog);
    if (!acceptance.ok) throw new Error(acceptance.reason);

    // --- server truth ---
    const rawSql = s9G22Raw;
    const truth = checkSqlTruth(
      // Captured by the S9 orchestration at the presence-ready sync point —
      // post-claim, pre-cascade — which is the moment G22's assertions are
      // ABOUT. (The cascade later erases the re-keyed monster by design.)
      s9.g22Tables,
      {
        a: events.find((e) => e.step === 'A-connect').data.identity,
        b: events.find((e) => e.step === 'B-connect').data.identity,
        c: events.find((e) => e.step === 'C-connect').data.identity,
        d: events.find((e) => e.step === 'D-connect').data.identity,
      },
    );
    if (!truth.ok) throw new Error(`server truth: ${truth.reason} :: raw ${rawSql.join(' | ')}`);

    // ---- M22-S9 verdicts ----
    const s9m = checkS9Milestones(events, exitCode);
    if (!s9m.ok) {
      throw new Error(`${s9m.reason} (signal ${exitSignal}; ${driverReport(drv)})`);
    }
    if (s9.censusCancel !== 0) {
      throw new Error(
        '[s9/disarm] ' +
          s9.censusCancel +
          ' deletion schedule row(s) survived the cancel — disarm is a no-op (PRV1-3)',
      );
    }
    if (s9.censusRedelete !== 1) {
      throw new Error(
        '[s9/rearm] expected exactly 1 deletion schedule row after redelete, found ' +
          s9.censusRedelete,
      );
    }
    // bt-16 (BT16.3): the grass encounter is a TACTICAL wild battle reached through
    // my_battle (the anchor) AND my_tactical_battle (its kind tag) — not a 1v1 battle.
    const wildLive = s9m.dataOf('S9-wild-live');
    if (!wildLive || wildLive.tactical !== true || wildLive.kind !== 'Wild') {
      throw new Error(
        '[s9/wild-tactical] the S9 grass encounter must be a tactical WILD battle (my_tactical_battle kind Wild), got ' +
          JSON.stringify(wildLive),
      );
    }
    const s9Entries = parseManifestTranscription(M22S9_MANIFEST_TRANSCRIPTION);
    const exportAssembly = checkExportAssembly(s9m.dataOf('S9-export-chunks').chunks, {
      exportableTables: s9Entries.filter((e) => e.exportable).map((e) => e.table),
      chunkRows: E2E_CHUNK_ROWS,
      sqlCounts: s9.pre.sqlCounts,
    });
    if (!exportAssembly.ok) throw new Error(exportAssembly.reason);
    const cascadeTruth = checkCascadeTruth({
      entries: s9Entries,
      pre: s9.pre,
      post: s9.post,
      allowlist: S9_VACUITY_ALLOWLIST,
      allowlistCap: S9_VACUITY_ALLOWLIST_CAP,
      seededFloor: S9_SEEDED_FLOOR,
      graceMs: E2E_GRACE_MS,
    });
    if (!cascadeTruth.ok) {
      const joinForensics = s9Sql
        .filter((l) => l.indexOf('deadline') !== -1 || l.indexOf('reaper_schedule') !== -1)
        .join(' | ');
      throw new Error(
        cascadeTruth.reason +
          ' :: join-forensics ' +
          joinForensics.slice(-1200) +
          ' :: sql tail ' +
          s9Sql.slice(-4).join(' | '),
      );
    }
    const s9Classified = s9Entries.filter((e) => e.policy !== 'NotOwned').length;

    return {
      ok: true,
      detail:
        `${acs6Tokens} ` +
        `live flow green on issuer port ${issuerPort} / host port ${stdbPort} (tmp ${tmp}): ` +
        `${milestones.reason}; ${truth.reason}; ${s9m.reason}; ${exportAssembly.reason}; ` +
        'S9-CASCADE-VERIFIED(classified=' +
        s9Classified +
        ' ' +
        cascadeTruth.detail +
        `); ${notes.join('; ')}`,
      ports: { issuerPort, stdbPort },
      tmp,
    };
  } catch (err) {
    // Every failure detail names both ports and the temp dir: a CI flake that
    // cannot be located is a flake that gets muted instead of fixed (R10).
    throw new Error(
      `${err?.message ?? String(err)} [issuer port ${issuerPort}, host port ${stdbPort}, ` +
        `tmp ${tmp}, host log tail: ${stdbLog.slice(-300)}]`,
    );
  } finally {
    // Teardown is best-effort and individually guarded: a teardown failure must
    // never mask (or manufacture) a result.
    try {
      if (driver) driver.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    if (stdb) {
      try {
        stdb.kill('SIGTERM');
        const deadline = Date.now() + 5000;
        while (stdb.exitCode === null && Date.now() < deadline) await sleep(200);
        if (stdb.exitCode === null) stdb.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    try {
      if (stub) {
        stub.server.close();
        stub.server.unref();
      }
    } catch {
      /* already closed */
    }
    try {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    try {
      if (markerOwned) unlinkSync(markerFile);
    } catch {
      /* best effort */
    }
  }
}

// ===========================================================================
// THE EVAL
// ===========================================================================

export default async function () {
  const name = 'account-e2e (G22 live claim flow)';

  // =========================================================================
  // PHASE 2 — the live flow.
  // =========================================================================
  const ci = !!process.env.CI;
  const hasSpacetime = toolPresent('spacetime', ['--version']);
  const hasCargo = toolPresent('cargo', ['--version']);
  const hasJust = toolPresent('just', ['--version']);
  const hasCli = hasSpacetime && hasCargo && hasJust;

  if (!shouldRunLive({ ci, hasCli })) {
    if (shouldFailLoudNoCli({ ci, hasCli })) {
      return {
        name,
        pass: false,
        detail:
          'CI: the live toolchain is absent (' +
          `spacetime=${hasSpacetime}, cargo=${hasCargo}, just=${hasJust}) — the CLI install step of the eval job in ci.yml ` +
          'appears to have regressed. G22 must never silently skip in CI: without it the entire ' +
          'guest-to-account claim flow ships unexercised.',
      };
    }
    return {
      name,
      pass: true,
      detail:
        'Live phase note-skipped: no live toolchain locally ' +
        `(spacetime=${hasSpacetime}, cargo=${hasCargo}, just=${hasJust}).`,
    };
  }

  let live;
  try {
    live = await runLivePhase();
  } catch (err) {
    return {
      name,
      pass: false,
      detail: `G22 live flow FAILED: ${err?.message ?? String(err)}`,
    };
  }
  return {
    name,
    pass: true,
    detail: `G22 ${live.detail}`,
  };
}
