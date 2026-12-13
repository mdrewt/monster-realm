# AGENTS.md — monster-realm

Project rules for coding agents. Inherits the workspace `AGENTS.md`. Architecture:
`ARCHITECTURE.md`. Decisions and their reasons: `docs/DECISIONS.md`.

## Toolchain (pinned)

| Tool                                                 | Version                                                                            | Pin                                                                                                                      |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Rust                                                 | 1.99.0 + `wasm32-unknown-unknown`, clippy, rustfmt                                 | `rust-toolchain.toml`                                                                                                    |
| spacetime CLI / host + `spacetimedb` crate + npm SDK | 2.16.1, always equal (SDK joined the lockstep 2026-10-15, see `docs/DECISIONS.md`) | root `Cargo.toml`; `SPACETIME_VERSION` in `scripts/ci-tools.sh` (the CLI both workflows run); `client/package-lock.json` |
| Node                                                 | 24.22.3 (`>=24.22.1 <25`)                                                          | `client/package.json` `engines`, workflows                                                                               |
| wasm-pack                                            | 0.15.0                                                                             | `WASM_PACK_VERSION` in `scripts/ci-tools.sh`                                                                             |

## Run

`just setup` · `just wasm` · `just ci` (the merge gate) · `just ci-fast <crate>` ·
`just test` · `just lint` · `just eval` · `just client-test` · `just gen` · `just e2e` ·
`just e2e-shards` (both need a running SpacetimeDB; `e2e-shards` is the fast full local run:
`MR_E2E_SHARDS` concurrent shards, each with its own database, see `README.md`).
Local play: `just playtest-up` (see `README.md`). Before a PR, after `just ci`:
`just mutate-diff origin/master` (mutants on the committed diff of game-core and server-module;
a crate with no diff is skipped; CI gates the server crate alone).

## Invariants

1. **game-core is the only place rules live.** Server reducers and the TypeScript
   client call it; they never re-implement a rule. Rust code never reads a wall clock
   or unseeded RNG (`clippy.toml` fails the lint).
2. **Reducers are thin and reject instead of clamping.** Identity comes from
   `ctx.sender()`; validate, call `game-core`, write; refuse with `Err`. Shared checks
   live in `server-module/src/guards.rs`.
3. **SpacetimeDB 2.x syntax:** `#[spacetimedb::table(accessor = x)]`, `ctx.sender()`,
   `ctx.database_identity()`. Details: `.claude/skills/spacetimedb-reducer`.
4. **Never hand-edit `client/src/module_bindings/`.** Regenerate with `just gen`; the
   `bindings-drift` eval fails on stale bindings.
5. **Never copy a game-core constant into TypeScript.** Export it from
   `client-wasm/src/lib.rs` and import that.
6. **Live-data safety.** New columns go at the end with a `#[default]`; any edit
   under `game-core/content/` bumps `CONTENT_VERSION` (`server-module/src/lib.rs`) and
   regenerates `evals/baselines/content-hash.json` (the eval prints the command).
   Per-player tables stay private behind an owner-scoped view.

## Code navigation

Graph tools first, Read/Grep as the fallback (harness `code-intel` skill): CodeGraph
and codebase-memory-mcp (cbm). The harness's `mr-cg-index <worktree>` indexes a slice worktree
for both (it leaves `<worktree>/.codegraph/codegraph.db`); re-run it after each edit batch. A loop
builder's cbm MCP normally serves its slice worktree (`index_status` shows which index answered);
other sessions reach a worktree's cbm index with `mr-cg-index --cbm-query <worktree> <tool> ...`.
Before changing a shared `game-core` signature, list its callers with CodeGraph
(`callers -l 50`) plus a grep for the bare name `<fn>` (macro bodies, calls through objects and callbacks, functions passed as values); cbm answers
set questions and `detect_changes`.
