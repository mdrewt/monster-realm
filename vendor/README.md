# vendor/

Two crates of the SpacetimeDB module SDK, copied from their crates.io packages and patched so that
the server module's tests can run natively against this repository's own host:

| Directory | Package |
|---|---|
| `spacetimedb/` | [`spacetimedb`](https://crates.io/crates/spacetimedb) |
| `spacetimedb-bindings-sys/` | [`spacetimedb-bindings-sys`](https://crates.io/crates/spacetimedb-bindings-sys) |

Both are at the version the root `Cargo.toml` pins exactly (`spacetimedb = { version = "=<version>", ... }`), which
`PRISTINE.sha256` also records; `[patch.crates-io]` there points at these two directories. They are not workspace members, so `cargo fmt`, `cargo clippy` and `cargo mutants`
never read them. The other `spacetimedb-*` crates (`-lib`, `-sats`, `-primitives`,
`-bindings-macro`, `-query-builder`) still come from crates.io.

## Why the copies exist

From crate 2.12.0 on, the vendor's crates refuse a native host. `spacetimedb-bindings-sys`
defines every host function itself on a non-wasm target (`mod native_link_stubs`).
`spacetimedb`'s table backend returns `HOST_CALL_FAILURE` on a non-wasm target without calling the
host, and a procedure's context refuses there too: its transactions and its database identity
panic, and its HTTP client returns an error. `server-module/src/native_host_tests.rs` defines the
host functions over an in-memory row store, with each HTTP answer stubbed by the test, so its test
binary needs the host calls to reach it. The decision is in `docs/DECISIONS.md`
("Server-module tests run on our own host ABI, over the two vendor crates patched where they refuse
a native host"); the measurements behind it are in `docs/spacetimedb-2.16.md` ("The vendor's
unit-test harness").

## What the patch changes

`native-host.patch` changes `#[cfg]` attributes and nothing else; the patch itself is the list of
sites, with their line numbers:

| File | Change |
|---|---|
| `spacetimedb-bindings-sys/src/lib.rs` | the `native_link_stubs` module is compiled on no target |
| `spacetimedb/src/table.rs` | in the table backend and its row iterator, the branch that calls the host is compiled on every target, and the branch that returns `HOST_CALL_FAILURE` on none |
| `spacetimedb/src/lib.rs` | `ReducerContext::database_identity()` and `ProcedureContext::database_identity()` read the `identity` host function unless `test-utils` is on natively; in `ProcedureContext::try_with_tx` (which `with_tx` calls), the branch that starts, commits and aborts a transaction through the host is compiled on every target, and the branch that panics on none |
| `spacetimedb/src/http.rs` | in `HttpClient::send`, the branch that calls the host is compiled on every target, with the imports and the two wire converters it uses, and the branch that returns the "only available in wasm" error on none |

On `wasm32` each patched attribute selects what the original selects, under every feature
choice, so the published module is built from the vendor's code. Native code without `test-utils`
takes the wasm branch. The guard test checks both: each changed line is a `#[cfg]` attribute with
its notice, and it evaluates each pair on wasm32.

Two limits. `ProcedureContext::sleep_until` is as published, so it panics natively. And the
native HTTP path uses three items the vendor compiles under
`any(target_arch = "wasm32", feature = "unstable")` (the wire-types import in `http.rs`, and
`read_bytes_source_as` with its import in `rt.rs`), so it builds natively only while the workspace
turns the crate's `unstable` feature on, which the guard test checks.

## License

Both crates are licensed under the Apache License, Version 2.0; each copy keeps its `LICENSE`. Each
changed line ends with the notice `// monster-realm: was <the original attribute>` (§4(b) of the
license). The rest of this repository is under the MIT license (`LICENSE` at the root).

## Provenance

`PRISTINE.sha256` records, for each crate, the sha256 of its `.crate` file (equal to the `cksum` in
the crates.io index) and the sha256 of every file of the unpacked package. Each copy leaves out the
package's `Cargo.lock`, which cargo ignores outside the workspace root; the manifest marks it
`omitted`. The test `nh_vendored_crates_are_the_crates_io_release_plus_the_patch` in
`server-module/src/native_host_tests.rs` undoes the patch in memory and checks every file against
the manifest, and that no file is missing or extra. The test trusts the manifest; the manifest is
checked against crates.io by re-running the re-vendor steps in a scratch directory and comparing
the result with `vendor/` (`docs/runbooks/spacetimedb-upgrade.md`, "Check vendor/ against
crates.io"), which any change to `vendor/` should get in review.

`cargo audit` does not check path packages, so CI audits these two crates under their crates.io
name and the version `Cargo.lock` records: `scripts/audit-vendored.mjs` lists them in a generated
lockfile with the crates.io source, `cargo audit` scans it against the RustSec database the
lockfile audit fetched, and the script fails the job itself when that database holds an advisory
affecting a locked version or a vendored crate is missing from the generated lockfile. The script
reads no ignore list, so an advisory accepted in `.cargo/audit.toml` still fails it. The upgrade
runbook also reads the vendor's own advisories at each hop, which RustSec can lag.

## Re-vendoring at a SpacetimeDB upgrade

Each hop copies both crates at the new version and re-applies the patch. The steps are in
`docs/runbooks/spacetimedb-upgrade.md` ("Re-vendor the two patched crates").
