set windows-shell := ["cmd.exe", "/c"]

# Published db name; env-driven (VITE_STDB_DB, the name the dev server's shell document also
# gives the client) so concurrent local integration/e2e runs can use distinct databases on one
# SpacetimeDB instance.
db := env_var_or_default("VITE_STDB_DB", "monster-realm")

setup:
    cargo fetch
    cd client && npm install --include=dev

# The merge gate. ci.yml runs these same recipes, one per step, split across parallel jobs.
# `eval` stays ahead of `wasm`: the parity evals leave a nodejs-target pkg that `wasm` replaces.
ci: lint typecheck account-typecheck account-test test module-definition eval security wasm client-typecheck client-test client-verify-build observability-validate

lint:
    cargo fmt --all --check
    cargo clippy --workspace --all-targets --all-features -- -D warnings
    client/node_modules/.bin/biome check .
    # e2e flake ratchet: no new fixed waits or hard-coded host:port literals in client/e2e.
    node scripts/e2e-lint.mjs

typecheck:
    cargo check --workspace --all-targets

# Rust tests, then five fail-closed node:test doors (ops observability suites, scripts/ tooling,
# the net-experiment suites, the justfile's own recipes, the Steam binding's build, whose floor
# is its count on Linux x64, where its builds run), then the tester guards' own fixture batteries
# (.claude/hooks), each held to a fixture floor.
# `node --test` exits 0 on a zero-test file, an all-skip file, or a failure followed by
# process.exit(0), so each door also requires at least one file (with nullglob an empty glob would
# leave a bare `node --test` to discover files by its own patterns), parses the summary (unparsed =
# fatal), and requires fail=0 and pass >= floor; the floor is what catches a test file that drops
# out. Re-derive a floor after removing tests.
test:
    #!/usr/bin/env bash
    set -euo pipefail
    # The module's tests join anonymously, so their build names `open_join`: a build that names no
    # feature enforces ownership and admits nobody.
    cargo nextest run --workspace --features monster-realm-module/open_join
    # The dev-reducer tests are compiled out of every build that does not name the feature.
    # `--workspace` plus a package filter keeps the workspace's unified dependency features, so
    # only the module recompiles; `-p` resolves features for the one package and rebuilds its deps.
    cargo nextest run --workspace --features monster-realm-module/dev_reducers -E 'package(monster-realm-module)'
    # The load build's game-core and module tests (the generated zones, dev_place_in_load_zone) are
    # compiled out of every other build; this line runs both packages whole with that feature.
    cargo nextest run --workspace --features monster-realm-module/load_test_zones -E 'package(game-core) | package(monster-realm-module)'
    # The ownership check refuses nobody on a build that names `open_join`, so the reducer's own
    # refusals run on a real dev-enforcing build: `dev_issuers` alone. `--no-default-features` keeps
    # the line that build whatever the manifest's `default` holds.
    cargo nextest run --workspace --no-default-features --features monster-realm-module/dev_issuers -E 'package(monster-realm-module) & test(/acs6_enforcing/)'
    # `mod official_build` compiles only on a build that names `official` and not `world`: the
    # official build's refusals of the unbind, the owner's drop and the join, run on that build.
    cargo nextest run --workspace --no-default-features --features monster-realm-module/official --no-tests=fail -E 'package(monster-realm-module) & test(/::world_binding_tests::official_build::/)'
    # `mod each_build` says which profile a build is and what the unbind and the owner's drop answer
    # on it. The first line above runs it on the `test` build; these run it on the `dev-enforcing`,
    # `official` and `world` builds, the build that names both release features, and the build
    # that names none.
    for features in monster-realm-module/dev_issuers monster-realm-module/official monster-realm-module/world monster-realm-module/official,monster-realm-module/world ''; do
        cargo nextest run --workspace --no-default-features ${features:+--features "$features"} --no-tests=fail -E 'package(monster-realm-module) & test(/::world_binding_tests::each_build::/)'
    done
    cargo test --doc --workspace
    door() {
        local label=$1 floor=$2 out pass fail
        shift 2
        if [ "$#" -eq 0 ]; then
            echo "$label: no test files matched" >&2
            exit 1
        fi
        out="$(mktemp)"
        node --test "$@" 2>&1 | tee "$out"
        pass="$(grep -Eo '^(ℹ|#) pass [0-9]+' "$out" | grep -Eo '[0-9]+$' | tail -1)"
        fail="$(grep -Eo '^(ℹ|#) fail [0-9]+' "$out" | grep -Eo '[0-9]+$' | tail -1)"
        if [ -z "$pass" ] || [ -z "$fail" ]; then
            echo "$label: could not parse the node --test summary" >&2
            exit 1
        fi
        if [ "$fail" -ne 0 ] || [ "$pass" -lt "$floor" ]; then
            echo "$label: pass=$pass fail=$fail (floor $floor)" >&2
            exit 1
        fi
    }
    shopt -s nullglob
    door "ops node suites" 227 ops/observability/relay/*.test.mjs ops/observability/checks/stack-config-checks.test.mjs ops/observability/validate.test.mjs
    door "scripts node suites" 531 scripts/*.test.mjs
    door "net-experiment node suites" 217 scripts/net-experiment/*.test.mjs
    door "justfile node suite" 96 justfile.test.mjs
    door "steam binding node suite" 46 desktop/electron/steamworks/binding.test.mjs
    guard() {
        local hook=$1 ok=$2 floor=$3 out n
        out="$(CLAUDE_PROJECT_DIR="$PWD" node "$hook" --selftest 2>&1)" || { echo "$out" >&2; exit 1; }
        echo "$out"
        n="$(grep -Eo "^$ok [0-9]+ fixtures" <<<"$out" | grep -Eo '[0-9]+' | tail -1)"
        if [ -z "$n" ] || [ "$n" -lt "$floor" ]; then
            echo "$hook: fixtures=${n:-unparsed} (floor $floor)" >&2
            exit 1
        fi
    }
    guard .claude/hooks/guard-tester-bash.mjs TESTER-GUARD-SELFTEST-OK 54
    guard .claude/hooks/guard-tester-write.mjs TESTER-WRITE-GUARD-SELFTEST-OK 23

eval:
    node evals/run.mjs

security:
    node scripts/check-secrets.mjs .

# Client-prediction wasm pkg (--target bundler); gitignored, imported by the client and evals.
wasm:
    wasm-pack build client-wasm --target bundler

client-typecheck:
    cd client && npm run typecheck

client-test:
    cd client && npm test

# Build the production client for the playtest DB (VITE_STDB_DB makes the build write
# dist/shell-config.js naming it) and prove client/dist ships no DEV debug hooks
# (__game/__mrTrade/__mrPvp/__mrTactics) and names that DB in shell-config.js only.
client-verify-build: wasm
    cd client && VITE_STDB_DB=monster-realm-playtest npm run build
    MR_PLAYTEST_DB=monster-realm-playtest node scripts/verify-build-hooks.mjs

# ---- account service (account-service/, its own lock file; docs/account-service.md) ----
# `just lint` lints the package with the rest of the tree.

# Install the package's dependencies when they are absent or older than its lock file, without
# running any dependency's install script. A node_modules that is a symlink (a worktree sharing
# another checkout's copy) is left alone.
account-install:
    #!/usr/bin/env bash
    set -euo pipefail
    cd account-service
    if [ -L node_modules ]; then exit 0; fi
    if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
        npm ci --ignore-scripts
    fi

# Run the local-dev profile, issuer http://localhost:4455. By default it listens on
# 127.0.0.1:4455 and keeps its database, and the signing keys it generates on first start, in
# account-service/.data. The recipe fixes the profile; every other MR_ACCOUNT_* setting is the
# caller's environment.
account-dev: account-install
    #!/usr/bin/env bash
    set -euo pipefail
    cd account-service
    MR_ACCOUNT_PROFILE=local-dev exec node src/server.ts

account-typecheck: account-install
    cd account-service && npm run typecheck

account-test: account-install
    cd account-service && npm test

# ---- desktop shell (desktop/, its own lock file; docs/refactors/desktop-shells.md) ----
# `just lint` lints the package with the rest of the tree, and `just test` runs the tests of the
# rules crate (desktop/shell-core) with the workspace's.

# Install the package's dependencies when they are absent or older than its lock file, without
# running any dependency's install script, then fetch the Electron binary the lock file names when
# it is absent (the one install script the app needs, run by name). A node_modules that is a
# symlink is left alone.
desktop-install:
    #!/usr/bin/env bash
    set -euo pipefail
    cd desktop
    if [ -L node_modules ]; then exit 0; fi
    if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
        npm ci --ignore-scripts
    fi
    if [ ! -f node_modules/electron/path.txt ]; then
        node node_modules/electron/install.js
    fi

# Make the project's own build of the Steam binding the binary the Electron app loads on Linux x64
# and Windows x64: steamworks.js at the commit desktop/electron/steamworks/binding.mjs pins, with
# binding.patch beside it, built with `cargo build --release --locked` and put over the binary of
# the npm package (docs/DECISIONS.md, "The Steam overlay's state comes from Steam's callback,
# through the project's own build of the binding"). Other platforms keep the published binary.
# It does nothing while the installed binary is this checkout's build, and needs the package
# installed (`desktop-install`) in this checkout itself: a desktop/node_modules that is a link to
# another checkout's, which `desktop-install` leaves alone, is refused, because the binary
# replaced would be that checkout's. A finished build is kept in ~/.cache/mr-steamworks; the first
# one for a commit and patch fetches from GitHub and crates.io, which every recipe that runs
# `desktop-build` then needs too.
#
# The binary that is there goes before anything is fetched or built, so a run that fails to
# fetch, patch or build leaves the app with no Steam binding, and it starts without Steam, until
# a run succeeds: the published binary never stands in for ours. `npm ci` brings the published
# binary back, so after `desktop-install` or `desktop-test` has installed the packages again, an
# app built earlier loads it until this recipe or `desktop-build` has run.
desktop-steamworks:
    node desktop/electron/steamworks/install.mjs

# Load the installed Steam binding as the app's main process does, with no Steam client running:
# it must list `GameOverlayActivated`, throw from `init`, and be alive half a second after its
# callback pump ran once. Then the tests of what `desktop-steamworks` left, among them the same
# check failing on the published binary (Linux). It fails while a Steam client is running.
desktop-steamworks-check:
    node desktop/electron/steamworks/check.mjs
    node --test desktop/electron/steamworks/built.test.mjs

# `cargo audit` over the lock file the Steam binding was built from, which `desktop-steamworks`
# keeps beside the finished build: run it after a build (a cache that was emptied since holds
# none, and cargo says so). Both advisories ignored are in `serde_json` 1.0.122, which that lock
# file pins, and both need JSON text to be parsed: RUSTSEC-2026-0650 overflows the stack while a
# `Value` is parsed from text, RUSTSEC-2026-0659 is undefined behaviour while text is read into a
# map keyed by `bool`. The binding parses no JSON text: it makes a `Value` from a Steam callback's
# fields (`serde_json::to_value`), and napi turns that into a JavaScript object.
desktop-steamworks-audit:
    #!/usr/bin/env bash
    set -euo pipefail
    lock="$(node desktop/electron/steamworks/install.mjs --lock)"
    cargo audit --ignore RUSTSEC-2026-0650 --ignore RUSTSEC-2026-0659 --file "$lock"

# The wasm build of the shells' rules, for Node: Electron's main process and the desktop tests
# load it from desktop/shell-core-wasm/pkg (gitignored).
desktop-wasm:
    wasm-pack build desktop/shell-core-wasm --target nodejs

# Typecheck everything TypeScript under desktop/, then run its unit tests, which run the rules
# crate's vectors against the wasm build. `args` go to vitest. The tests import client modules, so
# client/node_modules must be installed (`just setup`), and the typecheck follows the client's type
# imports into client-wasm/pkg, which `wasm` builds.
desktop-test *args: wasm desktop-install desktop-wasm
    cd desktop && npm run typecheck
    cd desktop && npx vitest run {{args}}

# Take the embedded module out of the built Electron app (`desktop-build` runs it first).
_desktop-unembed:
    node -e "require('node:fs').rmSync('desktop/electron/dist/module', { recursive: true, force: true })"

# Build what a desktop app serves and runs: the client's production bundle (with no shell
# document: the shell supplies it), the launcher page, and the Electron app's main process and
# preloads. The Tauri app's build embeds the first two. The Electron app loads the Steam binding
# from desktop/node_modules, where `desktop-steamworks` puts the project's build of it first.
#
# `module` names the server module the Electron app embeds, which is what it creates a world with
# and upgrades one to. Nothing is embedded unless it is named, and one never stands in for
# another: none (the default) builds an app that can create and open no world of its own;
# `open_join` builds the module for anonymous play, as `just build` does, and embeds it (its
# profile reads `test`): development and the desktop e2e; `world` runs `just release-module world`
# and embeds that artefact by the hash the recipe wrote beside it: a build to package. The Electron
# build checks the file against the hash and the profile it is given
# (desktop/electron/build.mjs). The module of the build before goes first of all
# (`_desktop-unembed`), so a build that fails at any step leaves an app that embeds none.
#
# `VITE_MR_OTLP_ENDPOINT`, from the environment or client/.env*, is the telemetry endpoint of the
# client bundle and of the Electron app alike (README.md, "Where the client connects"); with none,
# the app sends none.
desktop-build module="": _desktop-unembed wasm desktop-install desktop-steamworks desktop-wasm
    #!/usr/bin/env bash
    set -euo pipefail
    module={{quote(module)}}
    target="${CARGO_TARGET_DIR:-target}"
    embed=()
    case "$module" in
        "") ;;
        open_join)
            spacetime build --module-path server-module --features open_join
            wasm="$(realpath "$target/wasm32-unknown-unknown/release/monster_realm_module.wasm")"
            embed=(--module="$wasm" --module-sha256="$(sha256sum "$wasm" | cut -d' ' -f1)" --module-profile=test)
            ;;
        world)
            just release-module world
            wasm="$(realpath "$target/release-module/monster-realm-world.wasm")"
            embed=(--module="$wasm" --module-sha256="$(cut -d' ' -f1 "$wasm.sha256")" --module-profile=world)
            ;;
        *) echo "desktop-build: '$module' is not a module to embed: give open_join or world, or nothing" >&2; exit 64 ;;
    esac
    (cd client && npm run build)
    cd desktop
    npx vite build
    # Written this way because bash before 4.4 calls an empty array unset under `set -u`.
    node electron/build.mjs ${embed[@]+"${embed[@]}"}

# Two builds of the server module with different definitions, in target/desktop-modules/:
# `dev_reducers.wasm` has two reducers `open_join.wasm` has not, and the same tables. The tests that
# upgrade a world from one build to another take them from there: the worlds spec under
# `desktop-e2e electron`, and `windowsHost.test.ts`, which CI's `windows-host` job runs.
desktop-modules:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p target/desktop-modules
    for feature in dev_reducers open_join; do
        cargo build -p monster-realm-module --release --target wasm32-unknown-unknown --features "$feature"
        cp "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/monster_realm_module.wasm" \
            "target/desktop-modules/$feature.wasm"
    done

# Put the last build of the app together as a package in desktop/dist/monster-realm-<kind>/, in
# place of an earlier one: `kind` is `server` or `desktop`. Both take the `spacetimedb-standalone`
# binary from the directory of the `spacetime` CLI on PATH, and put its licence beside it.
_package kind:
    #!/usr/bin/env bash
    set -euo pipefail
    cli="$(spacetime --version | sed -n 's/^spacetime Path: //p')"
    [ -n "$cli" ] || { echo "{{kind}}-package: \`spacetime --version\` prints no path" >&2; exit 1; }
    host="$(dirname "$cli")/spacetimedb-standalone"
    case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) host="$host.exe" ;; esac
    node desktop/electron/build.mjs --{{kind}}-package={{quote(justfile_directory() / "desktop" / "dist" / ("monster-realm-" + kind))}} --host="$host"

# The standalone server package (docs/hosting.md): the server command, the module it creates and
# upgrades worlds with, the host binary, the client's production bundle and the rules crate's wasm
# build, put together in desktop/dist/monster-realm-server/. Run it with
# `node monster-realm-server.cjs`. `module` is `world` (the default: a package to give out) or
# `open_join` (anonymous play, for tests), as for `desktop-build`, which runs first.
server-package module="world": (desktop-build module) (_package "server")

# The Electron app as a player has it installed (docs/refactors/desktop-shells.md section 4.1), a
# plain tree in desktop/dist/monster-realm-desktop/ with the host binary beside the app, so that it
# can run worlds. Start it with `monster-realm-desktop` there. `module` is as for `server-package`.
# The `world` module enforces ownership: an app built with it and without `MR_WORLD_ISSUER` and
# `MR_WORLD_CLIENT_ID` makes worlds its own player cannot enter play in. That is not refused: the
# build prints only that no account service is named for worlds.
# `desktop-e2e electron` leaves its own test build there, in place of an earlier package.
desktop-package module="world": (desktop-build module) (_package "desktop")

# The Tauri app (desktop/tauri/src-tauri, a Cargo workspace of its own with its own lock file).
# It links the system webview: on Linux that is WebKitGTK 4.1 (Debian and Ubuntu:
# libwebkit2gtk-4.1-dev), which `just ci` does not need and these recipes do. Its build embeds the
# client's production bundle and the launcher page, so each recipe builds those first.

# Format check and clippy for the Tauri app's crate.
desktop-tauri-lint: desktop-build
    cd desktop/tauri/src-tauri && cargo fmt --check
    cd desktop/tauri/src-tauri && cargo clippy --all-targets -- -D warnings

# The Tauri app's unit tests. `args` go to nextest.
desktop-tauri-test *args: desktop-build
    cd desktop/tauri/src-tauri && cargo nextest run {{args}}

# The installable packages of the Tauri app for the system this runs on (Linux: .deb and .rpm;
# Windows: an NSIS installer, which puts Steam's library beside the executable; macOS: a .dmg),
# each named on a `PACKAGED` line. It fails when the build leaves none.
desktop-tauri-package: desktop-build
    #!/usr/bin/env bash
    set -euo pipefail
    cd desktop/tauri
    npx tauri build
    found=0
    while IFS= read -r package; do
        echo "PACKAGED $package"
        found=1
    done < <(find src-tauri/target/release/bundle -type f \( -name '*.deb' -o -name '*.rpm' -o -name '*.exe' -o -name '*.dmg' \) | sort)
    [ "$found" = 1 ] || { echo "desktop-tauri-package: the build left no package" >&2; exit 1; }

# Whether `desktop-e2e` runs its specs against an Electron app built with an account service for
# worlds (`just world_tickets=on desktop-e2e electron <specs>`); see that recipe.
world_tickets := "off"

# The desktop end-to-end spec through one shell's driver (`electron` or `tauri`), against a
# loopback SpacetimeDB the spec's setup starts on a free port with its own data directory and stops
# again; it needs the `spacetime` CLI and nothing running. The Electron app and the server package
# are built with the `open_join` module embedded, which the worlds they create in the spec are
# published with, and with a telemetry endpoint on loopback, where the worlds spec runs its own
# receiver; that spec also upgrades a world made with another build of the module, which
# `desktop-modules` builds first. The Electron app is also built with an official server of the
# run's own (the `MR_OFFICIAL_*` values below, all on loopback), which the Steam sign-in spec
# (`e2e/steam.spec.ts`) starts with the account service and a Steam fake: it needs `cargo` and the
# ports 14319 and 4455 free, and is skipped under Tauri. The ACME spec (`e2e/acme.spec.ts`)
# needs `docker`: it copies Pebble, a test certificate authority, out of an image pinned by digest
# and runs it on loopback; it fails where that cannot be done, and is skipped under Tauri, off
# Linux and with no address beyond loopback. The package spec (`e2e/package.spec.ts`) starts a copy
# of the app's package, which the recipe lays out from the same build, and is skipped under Tauri.
#
# That app names no account service for worlds, so its pages ask for no world ticket: a world of
# the spec would raise its account gate otherwise, and its module would ask an account service
# on the internet. The world-ticket tests of `e2e/steam.spec.ts` need an app that names
# one, so they run against the Electron bundles built again with `MR_WORLD_ISSUER` and
# `MR_WORLD_CLIENT_ID` set to the run's account service, and skip everywhere else. With no `args`
# under Electron the recipe runs them first; `world_tickets=on` runs `args` (which it then needs)
# against that app instead. Either way the bundles are built once more without the two values
# before the recipe goes on or ends, and the app it leaves keeps the `MR_OFFICIAL_*` values until
# `desktop-build` runs again. World-ticket tests that failed do not stop the other specs: the
# recipe fails once those have run.
# `args` go to Playwright. On Linux with no display it runs under `xvfb-run`. Electron's window is sandboxed: where the kernel refuses
# unprivileged user namespaces (Ubuntu 24.04's AppArmor default) Electron exits at start, and
# `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` allows them. The Tauri driver
# runs on Linux and needs `tauri-driver` (`cargo install tauri-driver --locked`) and
# `WebKitWebDriver` (Ubuntu 26.04: webkitgtk-webdriver; earlier releases: webkit2gtk-driver) on PATH.
desktop-e2e shell *args:
    #!/usr/bin/env bash
    set -euo pipefail
    shell={{quote(shell)}}
    world_tickets={{quote(world_tickets)}}
    args={{quote(args)}}
    otlp=https://127.0.0.1:14318
    official_uri=ws://127.0.0.1:14319
    official_db=mr-desktop-e2e-official
    official_issuer=http://localhost:4455
    case "$world_tickets" in
        off) ;;
        on)
            [ "$shell" = electron ] || { echo "desktop-e2e: only the Electron app asks for world tickets" >&2; exit 64; }
            [ -n "$args" ] || { echo "desktop-e2e: world_tickets=on needs the specs to run: the other specs fail against that app" >&2; exit 64; }
            ;;
        *) echo "desktop-e2e: world_tickets is on or off" >&2; exit 64 ;;
    esac
    built=(VITE_MR_OTLP_ENDPOINT="$otlp" VITE_MR_OTLP_INTERVAL_MS=15000
        MR_OFFICIAL_URI="$official_uri" MR_OFFICIAL_DB="$official_db"
        MR_OFFICIAL_ISSUER="$official_issuer" MR_OFFICIAL_CLIENT_ID=monster-realm)
    env "${built[@]}" MR_WORLD_ISSUER= MR_WORLD_CLIENT_ID= \
        {{quote(just_executable())}} --justfile {{quote(justfile())}} server-package open_join
    case "$shell" in
        electron)
            {{quote(just_executable())}} --justfile {{quote(justfile())}} _package desktop
            {{quote(just_executable())}} --justfile {{quote(justfile())}} desktop-modules
            ;;
        tauri)
            for tool in tauri-driver WebKitWebDriver; do
                command -v "$tool" >/dev/null 2>&1 || { echo "desktop-e2e: no $tool on PATH" >&2; exit 1; }
            done
            (cd desktop/tauri/src-tauri && cargo build --release)
            ;;
        *) echo "desktop-e2e: no driver for the shell '$shell': give electron or tauri" >&2; exit 64 ;;
    esac
    cd desktop
    run=(npx playwright test)
    if [ "$(uname -s)" = Linux ] && [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
        command -v xvfb-run >/dev/null 2>&1 || { echo "desktop-e2e: no display and no xvfb-run on PATH" >&2; exit 1; }
        run=(xvfb-run -a "${run[@]}")
    fi
    specs=(MR_SHELL="$shell" MR_E2E_OTLP_ENDPOINT="$otlp" MR_E2E_OFFICIAL_URI="$official_uri"
        MR_E2E_OFFICIAL_DB="$official_db" MR_E2E_OFFICIAL_ISSUER="$official_issuer")
    # The Electron bundles again, over the module the build above embedded, with `$1` as the
    # account service for worlds (nothing: none). The module is read from the copy at `$kept`:
    # the build empties the place it is embedded at first, so a build that stopped half-way has
    # left none there.
    bundles() {
        env "${built[@]}" MR_WORLD_ISSUER="$1" MR_WORLD_CLIENT_ID="${1:+monster-realm}" \
            node electron/build.mjs --module="$kept" \
            --module-sha256="$(sha256sum "$kept" | cut -d' ' -f1)" --module-profile=test
    }
    plain_again() {
        bundles ""
        rm -f "$kept"
        rmdir "$(dirname "$kept")"
    }
    # Run Playwright with the given arguments against the app that asks for world tickets, and
    # keep its status in `tickets`: the bundles are put back whatever it was.
    tickets=0
    with_world_tickets() {
        kept="$(mktemp -d)/module.wasm"
        cp electron/dist/module/module.wasm "$kept"
        trap plain_again EXIT
        bundles "$official_issuer"
        env "${specs[@]}" MR_E2E_WORLD_TICKETS=1 "${run[@]}" "$@" || tickets=$?
        trap - EXIT
        plain_again
        # A run that a signal ended (Ctrl-C) ends the recipe.
        [ "$tickets" -lt 128 ] || exit "$tickets"
    }
    if [ "$world_tickets" = on ]; then
        with_world_tickets {{args}}
        exit "$tickets"
    fi
    if [ "$shell" = electron ] && [ -z "$args" ]; then
        with_world_tickets e2e/steam.spec.ts -g 'rb-176'
    fi
    plain=0
    env "${specs[@]}" MR_E2E_WORLD_TICKETS= "${run[@]}" {{args}} || plain=$?
    if [ "$tickets" != 0 ]; then
        echo "desktop-e2e: the world ticket specs failed (status $tickets)" >&2
        [ "$plain" != 0 ] || exit "$tickets"
    fi
    exit "$plain"

# Upstream config validators in the digest-pinned images; --require-docker makes a missing
# docker a failure instead of a skip.
observability-validate:
    node ops/observability/validate.mjs --require-docker

# Regenerate the committed TS bindings (the bindings-drift eval diffs against these).
gen:
    spacetime generate --lang typescript --module-path server-module --out-dir client/src/module_bindings

# The dev loop's build, for anonymous play: it names `open_join`, as `just publish` does, so both
# share one cargo build.
build:
    spacetime build --module-path server-module --features open_join

# ---- modules to ship (docs/local-play.md §3, "The build input") ----

# Print the build profile a module artefact carries: the text of its `mr_build_profile` custom
# section, which the build writes from the constants it computed from its cargo features
# (`profile=`, `enforces_ownership=`, `dev_reducers=`, then a `login_issuer=` line per trusted
# issuer). Fails unless the artefact holds exactly one such section.
module-profile $wasm:
    #!/usr/bin/env node
    const { readFileSync } = require('node:fs');
    const artefact = new WebAssembly.Module(readFileSync(process.env.wasm));
    const sections = WebAssembly.Module.customSections(artefact, 'mr_build_profile');
    if (sections.length !== 1) {
      console.error(
        `module-profile: ${process.env.wasm} holds ${sections.length} mr_build_profile sections; a module build holds exactly one`,
      );
      process.exit(1);
    }
    process.stdout.write(Buffer.from(sections[0]));

# Build a module to ship: `official` (the official server: the production login issuer) or `world`
# (a world a player hosts: no login issuer). Both enforce ownership. It builds the module alone, with
# exactly that feature and no default, from the committed lock file, into a target directory of its
# own (the test and e2e builds share the other one), with no compiler flags from the environment or
# a config file and no compiler or wrapper named by the environment. It then reads the profile back
# from the artefact and refuses one that is not a WebAssembly module, is not the profile asked for,
# does not enforce ownership, compiles a dev reducer or names one, trusts anything but one `https:`
# login issuer (`official`) or none (`world`), or imports the host call
# `volatile_nonatomic_schedule_immediate` (scripts/verify-release-reducers.mjs). Last, it reads the
# definition the host reads from the artefact, with `spacetimedb-standalone extract-schema` from the
# directory of the `spacetime` CLI on PATH (the path `spacetime --version` prints), and refuses one
# that declares an HTTP handler, an HTTP route or a row filter
# (scripts/verify-release-reducers.mjs), or that it cannot read. An
# accepted artefact is copied to
# <target>/release-module/monster-realm-<profile>.wasm with its SHA-256 beside it (.sha256, the
# `sha256sum` format), and the last line printed is `release-module: <profile> <sha256> <path>`.
# Publish or embed that file by that hash.
release-module profile:
    #!/usr/bin/env bash
    set -euo pipefail
    profile={{quote(profile)}}
    case "$profile" in
        official|world) ;;
        *) echo "release-module: '$profile' is not a module to ship: give official or world" >&2; exit 64 ;;
    esac
    target="${CARGO_TARGET_DIR:-target}"
    build_dir="$target/release-module/$profile"
    out="$target/release-module/monster-realm-$profile.wasm"
    # A refused or failed build leaves no artefact from an earlier run to be taken for this one.
    rm -f "$out" "$out.sha256"
    # An empty CARGO_ENCODED_RUSTFLAGS is cargo's first source of flags, so it also overrides
    # `build.rustflags` and `target.*.rustflags` in a config file.
    env -u RUSTFLAGS -u CARGO_BUILD_RUSTFLAGS -u CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS \
        -u RUSTC -u RUSTC_WRAPPER -u RUSTC_WORKSPACE_WRAPPER CARGO_ENCODED_RUSTFLAGS= \
        cargo build --locked -p monster-realm-module --release --target wasm32-unknown-unknown --no-default-features --features "$profile" --target-dir "$build_dir"
    MR_PROFILE="$profile" MR_BUILT="$build_dir/wasm32-unknown-unknown/release/monster_realm_module.wasm" MR_OUT="$out" \
        MR_REDUCER_LIST={{quote(justfile_directory() / "scripts" / "verify-release-reducers.mjs")}} \
        node --input-type=module - <<'EOF'
    import { execFileSync } from 'node:child_process';
    import { createHash } from 'node:crypto';
    import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
    import { basename, dirname, join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { MR_PROFILE: profile, MR_BUILT: built, MR_OUT: out, MR_REDUCER_LIST: reducerList } = process.env;
    const { FORBIDDEN_REDUCERS, findDefinitionViolations, findModuleImportViolations } = await import(
      pathToFileURL(reducerList).href
    );
    const refuse = (why) => {
      console.error(`release-module: refusing ${built}: ${why}`);
      process.exit(1);
    };
    let bytes;
    let module;
    try {
      bytes = readFileSync(built);
      module = new WebAssembly.Module(bytes);
    } catch (e) {
      refuse(`it cannot be read as a WebAssembly module: ${e.message}`);
    }
    const sections = WebAssembly.Module.customSections(module, 'mr_build_profile');
    if (sections.length !== 1) refuse(`it holds ${sections.length} mr_build_profile sections, not one`);
    const lines = Buffer.from(sections[0]).toString('utf8').split('\n');
    if (lines.pop() !== '') refuse('its profile does not end with a newline');
    const issuerKey = 'login_issuer=';
    const issuers = lines.filter((l) => l.startsWith(issuerKey)).map((l) => l.slice(issuerKey.length));
    const facts = lines.filter((l) => !l.startsWith(issuerKey));
    const want = [`profile=${profile}`, 'enforces_ownership=true', 'dev_reducers=false'];
    if (facts.length !== want.length || facts.some((line, i) => line !== want[i])) {
      refuse(`its profile is ${JSON.stringify(facts)}, not ${JSON.stringify(want)}`);
    }
    const trusted =
      profile === 'official' ? issuers.length === 1 && issuers[0].startsWith('https:') : issuers.length === 0;
    if (!trusted) {
      refuse(`it trusts the login issuers ${JSON.stringify(issuers)}: official trusts one https issuer, world none`);
    }
    const named = FORBIDDEN_REDUCERS.filter((name) => bytes.includes(name));
    if (named.length > 0) refuse(`it names the dev reducer(s) ${named.join(', ')}`);
    const imported = findModuleImportViolations(module);
    if (imported.length > 0) refuse(`it imports the ${imported.join(', ')}`);
    const run = (file, args, what) => {
      try {
        return execFileSync(file, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        return refuse(`${what} failed, so its definition cannot be read: ${e.message}`);
      }
    };
    const pathKey = 'spacetime Path: ';
    const cliPath = run('spacetime', ['--version'], '`spacetime --version`')
      .split('\n')
      .find((l) => l.startsWith(pathKey));
    if (!cliPath) refuse('`spacetime --version` prints no path, so its definition cannot be read');
    const extractor = join(dirname(cliPath.slice(pathKey.length).trim()), 'spacetimedb-standalone');
    const definition = run(extractor, ['extract-schema', built], `\`${extractor} extract-schema\``);
    let violations;
    try {
      violations = findDefinitionViolations(definition);
    } catch (e) {
      refuse(`its definition cannot be read: ${e.message}`);
    }
    if (violations.length > 0) refuse(`its definition declares ${violations.join('; ')}`);
    // The bytes checked are the bytes written and hashed.
    writeFileSync(out, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(`${out}.sha256`, `${sha256}  ${basename(out)}\n`);
    console.log(`release-module: ${profile} ${sha256} ${realpathSync(out)}`);
    EOF

# Build the module naming no feature, as `just gen` and the bindings-drift eval do, and refuse it
# when it is not a WebAssembly module; when its build profile, as `just module-profile` prints it,
# is not exactly `profile=default`, `enforces_ownership=true`, `dev_reducers=false` (the no-feature
# build's: it enforces ownership, compiles no dev reducer and trusts no login issuer), naming the
# profile it found; when it imports the host call `volatile_nonatomic_schedule_immediate`; when the
# definition the host reads from it declares an HTTP handler, an HTTP route or a row filter; or
# when that definition cannot be read. The last line printed names the build and says it passed
# the import and definition checks. The ownership features gate no table, reducer, view, handler
# or filter, so the `open_join` build that `just build` and `just
# playtest-up` make has the same definition. The definition is read as `just release-module` reads
# it, with `spacetimedb-standalone extract-schema` from the directory of the `spacetime` CLI on
# PATH, and checked by scripts/verify-release-reducers.mjs. A native test cannot do this: the test
# binary keeps no describer that no test calls, so a handler or a filter never reaches the fixture's
# definition.
module-definition:
    #!/usr/bin/env bash
    set -euo pipefail
    target="${CARGO_TARGET_DIR:-target}"
    cargo build --locked -p monster-realm-module --release --target wasm32-unknown-unknown --target-dir "$target"
    MR_BUILT="$target/wasm32-unknown-unknown/release/monster_realm_module.wasm" \
        MR_DEFINITION_CHECK={{quote(justfile_directory() / "scripts" / "verify-release-reducers.mjs")}} \
        MR_JUST={{quote(just_executable())}} MR_JUSTFILE={{quote(justfile())}} \
        node --input-type=module - <<'EOF'
    import { execFileSync } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { dirname, join, resolve } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { MR_BUILT: built, MR_DEFINITION_CHECK: check, MR_JUST: just, MR_JUSTFILE: justfile } = process.env;
    const { FORBIDDEN_HOST_IMPORTS, findDefinitionViolations, findModuleImportViolations } = await import(
      pathToFileURL(check).href
    );
    const refuse = (why) => {
      console.error(`module-definition: refusing ${built}: ${why}`);
      process.exit(1);
    };
    let module;
    try {
      module = new WebAssembly.Module(readFileSync(built));
    } catch (e) {
      refuse(`it cannot be read as a WebAssembly module: ${e.message}`);
    }
    const run = (file, args, what, unread = 'its definition') => {
      try {
        return execFileSync(file, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        return refuse(`${what} failed, so ${unread} cannot be read: ${e.message}`);
      }
    };
    const profile = run(
      just,
      ['--justfile', justfile, 'module-profile', resolve(built)],
      '`just module-profile`',
      'its build profile',
    );
    const want = ['profile=default', 'enforces_ownership=true', 'dev_reducers=false'];
    if (profile !== `${want.join('\n')}\n`) {
      const found = profile.replace(/\n$/, '').split('\n');
      refuse(`its build profile is ${JSON.stringify(found)}, not ${JSON.stringify(want)}`);
    }
    const imported = findModuleImportViolations(module);
    if (imported.length > 0) refuse(`it imports the ${imported.join(', ')}`);
    const pathKey = 'spacetime Path: ';
    const cliPath = run('spacetime', ['--version'], '`spacetime --version`')
      .split('\n')
      .find((l) => l.startsWith(pathKey));
    if (!cliPath) refuse('`spacetime --version` prints no path, so its definition cannot be read');
    const extractor = join(dirname(cliPath.slice(pathKey.length).trim()), 'spacetimedb-standalone');
    const definition = run(extractor, ['extract-schema', built], `\`${extractor} extract-schema\``);
    let violations;
    try {
      violations = findDefinitionViolations(definition);
    } catch (e) {
      refuse(`its definition cannot be read: ${e.message}`);
    }
    if (violations.length > 0) refuse(`its definition declares ${violations.join('; ')}`);
    console.log(
      `module-definition: ${built} declares no HTTP handler, HTTP route or row filter and imports no ${FORBIDDEN_HOST_IMPORTS.join(', ')}`,
    );
    EOF

# Publish over whatever {{db}} holds, keeping its data, then re-seed as the owner: `init` runs
# only when a database is created, so `sync_content` is what brings the content and the protocol
# numbers of an existing one in line with the module just published. It refuses every caller but
# the identity that first published the database, and the recipe then exits non-zero.
# The build is the `open_join` build: `--build-options` hands cargo the feature on a
# `--module-path` publish. STDB_SERVER (default `local`) names the server on both calls: a loopback
# one is published to as the identity that host issued, and a database another identity owns is
# refused naming it, with no retry and no delete.
publish:
    #!/usr/bin/env bash
    set -euo pipefail
    server="${STDB_SERVER:-local}"
    db="{{db}}"
    # A loopback server is published to as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    out="$(mktemp)"
    trap 'rm -f "$out"' EXIT
    if ! spacetime publish -s "$server" --module-path server-module --build-options="--features open_join" "$db" 2>&1 | tee "$out"; then
        node scripts/local-host-login.mjs --owner-refusal "$db" "$server" < "$out" >&2 || true
        exit 1
    fi
    spacetime call -s "$server" "$db" sync_content

# Playwright multi-client e2e (both projects) against a running spacetime. `args` go to
# Playwright: each of CI's e2e-shard jobs runs one `--shard=i/N`.
e2e *args: wasm
    cd client && npm run e2e -- {{args}}

# The whole e2e suite as MR_E2E_SHARDS concurrent Playwright shard processes against the ONE
# running SpacetimeDB (STDB_SERVER / VITE_STDB_URI as for `just e2e`). Each shard owns a database
# ({{db}}-shard-<i>) and a vite port (MR_E2E_PORT, default 5290, plus <i>), so the specs' exact
# live-population assertions hold per shard. The dev_reducers module is built here and always
# passed as MR_DEV_MODULE_WASM: a publish without that feature passes globalSetup and then fails
# every spec that calls a dev reducer. Exits non-zero naming each failed shard and its log; a
# shard that passed no test counts as failed, because `--shard` lets an empty shard exit 0.
# MR_E2E_SHARDS defaults to 8; README "Running the e2e suite locally" has the measurements and
# the budget rule. A loopback server is logged in to once, before the shards start, so the
# shards' globalSetups find the host's identity already in its per-host config.
e2e-shards: wasm
    #!/usr/bin/env bash
    set -euo pipefail
    n="${MR_E2E_SHARDS:-8}"
    [[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "e2e-shards: MR_E2E_SHARDS '$n' is not a positive integer" >&2; exit 64; }
    base_port="${MR_E2E_PORT:-5290}"
    cargo build -p monster-realm-module --release --target wasm32-unknown-unknown --features dev_reducers
    MR_DEV_MODULE_WASM="$(realpath "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/monster_realm_module.wasm")"
    export MR_DEV_MODULE_WASM
    server="${STDB_SERVER:-local}"
    # A loopback server is published to as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    cd client
    out=test-results/shards
    mkdir -p "$out"
    pids=()
    # Stopping the recipe stops every shard's whole tree: npm does not pass the signal on, and
    # Playwright starts vite and chromium in sessions of their own, where a vite left behind
    # keeps its port and fails that shard's next run.
    stop_tree() {
        local child
        for child in $(pgrep -P "$1"); do stop_tree "$child"; done
        kill "$1" 2>/dev/null || true
    }
    trap 'for pid in "${pids[@]}"; do stop_tree "$pid"; done' INT TERM
    for i in $(seq 1 "$n"); do
        VITE_STDB_DB="{{db}}-shard-$i" MR_E2E_PORT=$((base_port + i)) \
            PLAYWRIGHT_JSON_OUTPUT_FILE="$out/shard-$i.json" \
            npm run --silent e2e -- --shard="$i/$n" --output="$out/shard-$i" > "$out/shard-$i.log" 2>&1 &
        pids+=("$!")
    done
    failed=0
    for i in $(seq 1 "$n"); do
        status=ok
        wait "${pids[$((i - 1))]}" || status=FAILED
        counts="$(grep -E '^ +[0-9]+ (passed|failed|flaky|skipped|did not run)' "$out/shard-$i.log" | tr -s ' \n' ' ' || true)"
        [[ "$counts" == *" passed"* ]] || status=FAILED
        [ "$status" = ok ] || failed=$((failed + 1))
        echo "e2e-shards: shard $i/$n $status —${counts:- no summary }— client/$out/shard-$i.log"
    done
    if [ "$failed" -gt 0 ]; then
        echo "e2e-shards: $failed of $n shards failed" >&2
        exit 1
    fi

# Inner loop for one crate. The module's tests join anonymously, so its test build names
# `open_join`; cargo refuses that feature on any other crate.
ci-fast crate:
    cargo clippy -p {{crate}} --all-targets --all-features -- -D warnings
    cargo nextest run -p {{crate}} {{ if crate == "monster-realm-module" { "--features open_join" } else { "" } }}
    cargo test --doc -p {{crate}}

# Opt-in local sccache: eval "$(just cache-on)"
cache-on:
    @echo 'export RUSTC_WRAPPER=sccache'
    @echo 'export SCCACHE_DIR=${SCCACHE_DIR:-$HOME/.cache/sccache}'
    @echo 'export SCCACHE_CACHE_SIZE=${SCCACHE_CACHE_SIZE:-2G}'
    @echo 'export CARGO_INCREMENTAL=0'

# ---- slow gates (.github/workflows/nightly.yml; ci.yml runs mutate-diff on a pull request) ----

# criterion bench of the game-core hot paths; fails on a committed-ceiling breach
# (game-core/benches/budgets.rs). Clean estimates so a restored cache can't feed stale data;
# CRITERION_HOME is absolute because cargo runs the bench with cwd = game-core/.
perf-budget:
    #!/usr/bin/env bash
    set -euo pipefail
    export CRITERION_HOME="${CARGO_TARGET_DIR:-$PWD/target}/criterion"
    rm -rf "$CRITERION_HOME"
    cargo bench -p game-core --bench hot_paths

# Client line coverage, report-only (text + json-summary; no threshold). `wasm` first: specs
# that import main.ts need the pkg, and vitest writes no report if any test fails.
coverage: wasm
    cd client && npm ci && npm i --no-save -D @vitest/coverage-v8@$(node -p 'require("vitest/package.json").version') && npx vitest run --coverage --coverage.provider=v8 --coverage.reporter=text --coverage.reporter=json-summary

# Every crate's mutants. The module's tests join anonymously, so each test run names `open_join`;
# `--test-workspace=true` makes each mutant's run the whole workspace's, because cargo refuses the
# feature on a run that selects only a package without it. nextest, because the module's tests
# need a process each.
mutate:
    cargo mutants --workspace --test-workspace=true --features monster-realm-module/open_join --test-tool nextest

# game-core mutation gate, zero tolerance: any missed mutant fails; timeouts are
# tolerated only when missed=0.
#
# `shard` ("k/n", 0-based; empty = the whole crate) is how the nightly fits under GitHub's 6 h job cap:
# the crate outgrew one serial job, so CI runs n shards in a matrix. Each shard is
# its own zero-tolerance verdict, so the AND over the shards equals the unsharded gate.
mutate-core shard="":
    #!/usr/bin/env bash
    set -euo pipefail
    [[ "{{shard}}" =~ ^([0-9]+/[0-9]+)?$ ]] || { echo "mutate-core: shard '{{shard}}' is not k/n" >&2; exit 64; }
    # round-robin: mutant i runs on shard i % n, so the slow files spread evenly over the shards.
    shard_args=(); [ -n "{{shard}}" ] && shard_args=(--shard "{{shard}}" --sharding round-robin)
    # Backstop for a runaway-allocation mutant (one once pushed ~550 MB/s until the whole 16 GB
    # runner died, see .cargo/mutants.toml #5): cap each process's address space so the allocation
    # aborts the test (= caught) instead of taking the machine down. The unmutated build + full
    # test run fits in 8 GB. `|| true`: platforms without `ulimit -v` simply run uncapped.
    ulimit -v 8000000 2>/dev/null || true
    # cargo-mutants rebuilds once per mutant and dtolnay/rust-toolchain exports CARGO_INCREMENTAL=0
    # into GITHUB_ENV. Incremental cuts the game-core rebuild per mutant from ~15 s to ~4 s
    # (measured, same verdicts).
    export CARGO_INCREMENTAL=1
    echo "CARGO_INCREMENTAL=$CARGO_INCREMENTAL"
    status=0
    cargo mutants -p game-core ${shard_args[@]+"${shard_args[@]}"} || status=$?
    # 0 = clean; 2 = missed mutants; 3 = timeouts. Anything else is not a mutation verdict.
    if [ "$status" -ne 0 ] && [ "$status" -ne 2 ] && [ "$status" -ne 3 ]; then
        echo "cargo mutants failed with exit $status (not a mutation verdict)" >&2
        exit "$status"
    fi
    if [ ! -f mutants.out/missed.txt ]; then
        echo "mutants.out/missed.txt absent — cannot verify zero-missed" >&2
        exit 1
    fi
    missed=$(wc -l < mutants.out/missed.txt)
    echo "mutate-core: missed=$missed (zero-tolerance)"
    if [ "$missed" -gt 0 ]; then
        echo "game-core mutation gate: $missed surviving mutant(s) — zero-tolerance" >&2
        exit 1
    fi

# Mutate only the code COMMITTED since `base` (uncommitted edits are not seen); `base...HEAD`
# diffs from the merge base. `package` empty = game-core and server-module, the local pre-push
# check; `monster-realm-module` alone is the server's zero-tolerance gate, which CI runs on every
# pull request. A crate whose diff is empty is skipped without building. cargo-mutants' exit code is
# read as in mutate-core (0, 2 and 3 are verdicts; anything else fails with that code); a missed
# mutant exits 1, and timeouts with none missed exit 0.
#
# Each crate is its own cargo-mutants run over its own diff, so a mutant is tested by its own
# crate's tests. The module's run names `open_join`, because its tests join anonymously; cargo
# refuses that feature on a run that selects game-core alone, so the two crates cannot share a
# run. A crate with a survivor stops the recipe, so `mutants.out` then holds that crate's run.
mutate-diff base="origin/master" package="":
    #!/usr/bin/env bash
    set -euo pipefail
    case "{{package}}" in
        "") crates=(game-core monster-realm-module) ;;
        monster-realm-module) crates=(monster-realm-module) ;;
        *) echo "mutate-diff: package '{{package}}' is not empty or monster-realm-module" >&2; exit 64 ;;
    esac
    diff_file=$(mktemp)
    trap 'rm -f "$diff_file"' EXIT
    ulimit -v 8000000 2>/dev/null || true
    # One rebuild per mutant: incremental, for the same reason as mutate-core.
    export CARGO_INCREMENTAL=1
    for crate in "${crates[@]}"; do
        case "$crate" in
            game-core) path=game-core; features=() ;;
            monster-realm-module) path=server-module; features=(--features open_join) ;;
        esac
        git diff "{{base}}...HEAD" -- "$path" > "$diff_file"
        [ -s "$diff_file" ] || { echo "mutate-diff: no $path changes vs {{base}}"; continue; }
        status=0
        cargo mutants -p "$crate" ${features[@]+"${features[@]}"} --test-tool nextest --in-diff "$diff_file" || status=$?
        if [ "$status" -ne 0 ] && [ "$status" -ne 2 ] && [ "$status" -ne 3 ]; then
            echo "cargo mutants failed with exit $status (not a mutation verdict)" >&2
            exit "$status"
        fi
        # Judge by missed.txt, not the exit code alone: exit 3 (timeouts) can accompany missed mutants.
        if [ -s mutants.out/missed.txt ]; then
            cat mutants.out/missed.txt >&2
            echo "mutate-diff: $(grep -c '' mutants.out/missed.txt) missed mutant(s) in the $path diff" >&2
            exit 1
        fi
    done

# The full server-module mutation sweep, a report: it lists every surviving mutant and exits 0
# whatever survives; it fails only when cargo-mutants gave no verdict. The server's zero-tolerance
# gate is `mutate-diff` on a pull request's changed lines; the weekly sweep files these survivors
# as one issue. The crate is `monster-realm-module`; its tests join anonymously, so the test build
# names `open_join`.
#
# Unsharded (`shard` empty) it runs the whole crate. The weekly sweep runs a matrix of `k/n` shards
# to fit the 6 h job cap.
mutate-server shard="":
    #!/usr/bin/env bash
    set -euo pipefail
    [[ "{{shard}}" =~ ^([0-9]+/[0-9]+)?$ ]] || { echo "mutate-server: shard '{{shard}}' is not k/n" >&2; exit 64; }
    # round-robin: mutant i runs on shard i % n. The mutants whose tests run longest sit in the last
    # files (tactics*, trading*), so consecutive slices leave the last shards far slower.
    shard_args=(); [ -n "{{shard}}" ] && shard_args=(--shard "{{shard}}" --sharding round-robin)
    # Same runaway-allocation backstop as mutate-core (protects the 16 GB runner).
    ulimit -v 8000000 2>/dev/null || true
    # Incremental for the same reason as mutate-core: it cuts the server rebuild per mutant from
    # ~20 s to ~5 s (measured, same verdicts).
    export CARGO_INCREMENTAL=1
    echo "CARGO_INCREMENTAL=$CARGO_INCREMENTAL"
    status=0
    cargo mutants -p monster-realm-module --features open_join --test-tool nextest ${shard_args[@]+"${shard_args[@]}"} || status=$?
    # 0 = clean; 2 = missed mutants; 3 = timeouts (a hang is a detection, so they count as
    # caught; they may accompany missed). Anything else (a build or baseline test failure) is not a
    # verdict, so there is no survivor list to report: fail.
    if [ "$status" -ne 0 ] && [ "$status" -ne 2 ] && [ "$status" -ne 3 ]; then
        echo "cargo mutants failed with exit $status (not a mutation verdict)" >&2
        exit "$status"
    fi
    # Without the file the report would read as zero survivors.
    if [ ! -f mutants.out/missed.txt ]; then
        echo "mutate-server: mutants.out/missed.txt absent — no survivor list to report" >&2
        exit 1
    fi
    echo "mutate-server: $(grep -c '' mutants.out/missed.txt || true) surviving mutant(s)${shard_args[*]:+ in shard {{shard}}} — a report, not a gate"
    cat mutants.out/missed.txt

# Republish over live data with a bumped CONTENT_VERSION and assert data survives + re-seeds.
# Needs a running SpacetimeDB; isolated DB name. A database another identity owns is refused
# naming it.
smoke-republish:
    #!/usr/bin/env bash
    set -euo pipefail
    server="${STDB_SERVER:-http://127.0.0.1:3000}"
    db="${MR_SMOKE_DB:-monster-realm-smoke}"
    # A loopback server is published to as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    out="$(mktemp)"
    trap 'rm -f "$out"' EXIT
    if ! bash scripts/smoke-republish.sh "$server" "$db" 2>&1 | tee "$out"; then
        node scripts/local-host-login.mjs --owner-refusal "$db" "$server" < "$out" >&2 || true
        exit 1
    fi

# The load driver for a few seconds: one level of 20 bots against the database MR_LOAD_DB (default
# monster-realm-load, kept apart from the dev database), which must already hold a published
# `open_join` module build: the bots join anonymously. Needs a running SpacetimeDB (STDB_SERVER,
# default http://127.0.0.1:3000). Prints the
# JSON report on stdout and the level table on stderr, then exits non-zero when the run fails, the
# ramp aborts or the level is invalid (--fail-on-invalid).
load-smoke:
    cargo run -q -p sim-harness --bin mr_load_driver -- --server "${STDB_SERVER:-http://127.0.0.1:3000}" --db "${MR_LOAD_DB:-monster-realm-load}" --clients-start 20 --clients-max 20 --hold-scrapes 8 --scrape-interval-ms 1000 --run-id "$(date -u +%Y%m%dT%H%M%SZ)-load-smoke" --fail-on-invalid

# Build the load-only module (feature load_test_zones: game-core's 100 generated 16x16 zones, ids
# 10000-10099, and the dev reducer dev_place_in_load_zone) and publish it, data deleted, to
# MR_LOAD_HOST_DB (default monster-realm-load-zones) on STDB_SERVER (default
# http://127.0.0.1:3000). Then drive it, e.g. `cargo run -q -p sim-harness --bin mr_load_driver --
# --db monster-realm-load-zones --zones 100 --hot-zone 50 --walking-share 30 ...`. It is a dev build
# (every dev reducer is in it), so it publishes only to a database named monster-realm-load-zones*,
# only to an http(s) URL on a loopback host unless MR_LOAD_ALLOW_REMOTE=1, and builds in its own
# target dir so no other build's wasm is overwritten.
load-host:
    #!/usr/bin/env bash
    set -euo pipefail
    server="${STDB_SERVER:-http://127.0.0.1:3000}"
    db="${MR_LOAD_HOST_DB:-monster-realm-load-zones}"
    case "${db,,}" in
        monster-realm-load-zones*) ;;
        *) echo "load-host: refusing to publish the load build to '$db': the name must start with monster-realm-load-zones" >&2; exit 1 ;;
    esac
    case "$server" in
        http://*|https://*) ;;
        *) if [ "${MR_LOAD_ALLOW_REMOTE:-}" != "1" ]; then echo "load-host: STDB_SERVER '$server' is not an http(s) URL, so its host cannot be checked (set MR_LOAD_ALLOW_REMOTE=1 to allow)" >&2; exit 1; fi ;;
    esac
    hostport="${server#*://}"
    hostport="${hostport%%/*}"
    case "$hostport" in *@*) hostport="userinfo" ;; esac
    case "${hostport%:*}" in
        127.0.0.1|localhost|\[::1\]) ;;
        *) if [ "${MR_LOAD_ALLOW_REMOTE:-}" != "1" ]; then echo "load-host: refusing to publish a dev build to non-loopback '$server' (set MR_LOAD_ALLOW_REMOTE=1 to allow)" >&2; exit 1; fi ;;
    esac
    # A loopback server is published to as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    target_dir="${CARGO_TARGET_DIR:-target}/load-host"
    cargo build -p monster-realm-module --release --target wasm32-unknown-unknown --features load_test_zones --target-dir "$target_dir"
    out="$(mktemp)"
    trap 'rm -f "$out"' EXIT
    if ! spacetime publish -s "$server" --bin-path "$target_dir/wasm32-unknown-unknown/release/monster_realm_module.wasm" --delete-data -y "$db" 2>&1 | tee "$out"; then
        node scripts/local-host-login.mjs --owner-refusal "$db" "$server" < "$out" >&2 || true
        exit 1
    fi

# ---- local playtest ops (need a live SpacetimeDB; docs/runbooks/playtest-ops.md) ----
# Env: STDB_SERVER (default http://127.0.0.1:3000), MR_PLAYTEST_DB (default monster-realm-playtest).
# On a loopback server each recipe runs as the identity that host issued, kept in one CLI config
# per host (scripts/local-host-login.mjs); the playtest database's owner is that identity.

# Fail fast when no SpacetimeDB answers. `server ping` resolves nicknames the same way
# `publish -s` does but exits 0 on any HTTP reply, so match its "Server is online" line;
# `timeout` because ping never gives up on a black-holed host.
playtest-preflight:
    #!/usr/bin/env bash
    set -euo pipefail
    STDB_SERVER="${STDB_SERVER:-http://127.0.0.1:3000}"
    command -v spacetime >/dev/null 2>&1 || { echo "playtest-preflight: the 'spacetime' CLI is not on PATH — install it before running playtest-*." >&2; exit 1; }
    command -v timeout >/dev/null 2>&1 || { echo "playtest-preflight: GNU 'timeout' is not on PATH (macOS: brew install coreutils) — the probe cannot be bounded." >&2; exit 1; }
    if ! PING_OUT=$(timeout 10 spacetime server ping "$STDB_SERVER" 2>&1) || ! printf '%s' "$PING_OUT" | grep -q 'Server is online'; then
        echo "playtest-preflight: no SpacetimeDB responding at $STDB_SERVER — $(printf '%s' "$PING_OUT" | tail -n 1). Start one first: 'spacetime start' — or set STDB_SERVER to the host you meant." >&2
        exit 1
    fi

# Publish the playtest module to the isolated playtest DB, seed content, prove no dev reducers /
# DEV hooks, build the client, and serve the production build. The module is the `open_join` build
# with no dev reducer: a playtester has no account, and a build that names no feature admits
# nobody. Depends on `wasm` so a fresh clone's `npm run build` finds the prediction pkg.
playtest-up: wasm
    #!/usr/bin/env bash
    set -euo pipefail
    export STDB_SERVER="${STDB_SERVER:-http://127.0.0.1:3000}"
    export MR_PLAYTEST_DB="${MR_PLAYTEST_DB:-monster-realm-playtest}"
    if [ "${MR_PLAYTEST_DB,,}" = "monster-realm" ]; then
        echo "playtest-up: refusing to publish to the dev-default DB 'monster-realm' — set MR_PLAYTEST_DB to an isolated name" >&2
        exit 1
    fi
    server="$STDB_SERVER"
    # The preflight needs no identity, so a stopped host gets its guidance before any login.
    just playtest-preflight
    # A loopback server is published to as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    spacetime build --module-path server-module --features open_join
    out="$(mktemp)"
    trap 'rm -f "$out"' EXIT
    if ! spacetime publish -s "$STDB_SERVER" --module-path server-module --build-options="--features open_join" -y "$MR_PLAYTEST_DB" 2>&1 | tee "$out"; then
        node scripts/local-host-login.mjs --owner-refusal "$MR_PLAYTEST_DB" "$STDB_SERVER" < "$out" >&2 || true
        exit 1
    fi
    if ! SYNC_OUT=$(spacetime call -s "$STDB_SERVER" "$MR_PLAYTEST_DB" sync_content 2>&1); then
        echo "playtest-up: sync_content call exited non-zero: $SYNC_OUT" >&2
        exit 1
    fi
    if echo "$SYNC_OUT" | grep -qi "rejected\|unauthorized"; then
        echo "playtest-up: sync_content was rejected (check owner identity): $SYNC_OUT" >&2
        exit 1
    fi
    just playtest-verify-release
    # A production client needs a shell document: VITE_STDB_DB makes the build write
    # dist/shell-config.js naming the playtest DB, which `vite preview` then serves.
    ( cd client && VITE_STDB_DB="$MR_PLAYTEST_DB" npm run build )
    just playtest-verify-build
    # `exec` makes $! vite's own PID so playtest-down can stop it; `disown` survives recipe exit.
    ( cd client && exec ./node_modules/.bin/vite preview ) &
    PREVIEW_PID=$!
    disown "$PREVIEW_PID" 2>/dev/null || true
    echo "$PREVIEW_PID" > "${TMPDIR:-/tmp}/mr-playtest-preview.pid"
    echo "playtest-up: serving the production build on the vite preview URL printed above; DB=$MR_PLAYTEST_DB server=$STDB_SERVER"

# Stop the preview; the published module and data persist.
playtest-down:
    #!/usr/bin/env bash
    set -euo pipefail
    kill "$(cat "${TMPDIR:-/tmp}/mr-playtest-preview.pid")" 2>/dev/null || true
    rm -f "${TMPDIR:-/tmp}/mr-playtest-preview.pid"
    echo "playtest-down: preview stopped. The published module + data persist (use 'just playtest-wipe' for a fresh state)."

# Prove the published playtest module exposes no dev reducers (describe --json).
playtest-verify-release:
    #!/usr/bin/env bash
    set -euo pipefail
    server="${STDB_SERVER:-http://127.0.0.1:3000}"
    # A loopback server is read as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    node scripts/verify-release-reducers.mjs

# Prove the built client/dist carries no DEV debug hooks and that its shell-config.js, and no
# other file, names $MR_PLAYTEST_DB.
playtest-verify-build:
    node scripts/verify-build-hooks.mjs

# Delete-data republish + reseed of the playtest DB with the same `open_join` build, then
# re-verify no dev reducers.
playtest-wipe:
    #!/usr/bin/env bash
    set -euo pipefail
    export STDB_SERVER="${STDB_SERVER:-http://127.0.0.1:3000}"
    export MR_PLAYTEST_DB="${MR_PLAYTEST_DB:-monster-realm-playtest}"
    if [ "${MR_PLAYTEST_DB,,}" = "monster-realm" ]; then
        echo "playtest-wipe: refusing to wipe the dev-default DB 'monster-realm' — set MR_PLAYTEST_DB to an isolated name" >&2
        exit 1
    fi
    server="$STDB_SERVER"
    # The preflight needs no identity, so a stopped host gets its guidance before any login.
    just playtest-preflight
    # A loopback server is published to as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    out="$(mktemp)"
    trap 'rm -f "$out"' EXIT
    if ! spacetime publish -s "$STDB_SERVER" --module-path server-module --build-options="--features open_join" --delete-data -y "$MR_PLAYTEST_DB" 2>&1 | tee "$out"; then
        node scripts/local-host-login.mjs --owner-refusal "$MR_PLAYTEST_DB" "$STDB_SERVER" < "$out" >&2 || true
        exit 1
    fi
    if ! SYNC_OUT=$(spacetime call -s "$STDB_SERVER" "$MR_PLAYTEST_DB" sync_content 2>&1); then
        echo "playtest-wipe: sync_content call exited non-zero: $SYNC_OUT" >&2
        exit 1
    fi
    if echo "$SYNC_OUT" | grep -qi "rejected\|unauthorized"; then
        echo "playtest-wipe: sync_content was rejected (check owner identity): $SYNC_OUT" >&2
        exit 1
    fi
    just playtest-verify-release

# The overnight experiment's runner (docs/net-experiment.md): night | dry-run | record | status |
# stop, with --run-dir, --lanes, --retry-failed, --no-sidecar, --against, --seed, --out. A night
# runs for hours, starts its own SpacetimeDB host and needs the machine to itself.
net-experiment *args:
    node scripts/net-experiment/run.mjs {{args}}

# A night's recorded walks replayed offline through this checkout's watcher (docs/net-experiment.md,
# "Replaying a night"): <run-dir>[:<arm>] [--set name=value ...] [--try a=b,c=d ...]
# [--night name=value ...] [--cells <regex>] [--model-only] [--out <file>].
net-replay *args:
    node scripts/net-experiment/replay-cli.mjs {{args}}

# Aggregate playtest_event into the GDD §4 H1/H2 proxy report.
playtest-report:
    #!/usr/bin/env bash
    set -euo pipefail
    export STDB_SERVER="${STDB_SERVER:-http://127.0.0.1:3000}"
    export MR_PLAYTEST_DB="${MR_PLAYTEST_DB:-monster-realm-playtest}"
    server="$STDB_SERVER"
    # A loopback server is read as the identity that host issued (one CLI config per host,
    # scripts/local-host-login.mjs); any other server stays on the operator's login.
    cfg="$(node scripts/local-host-login.mjs "$server")"
    if [ -n "$cfg" ]; then export XDG_CONFIG_HOME="$cfg"; fi
    node scripts/playtest-report.mjs
