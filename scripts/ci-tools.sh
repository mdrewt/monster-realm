#!/usr/bin/env bash
# Installs the pinned command-line tools the workflows run (just, wasm-pack, the SpacetimeDB CLI
# and host) into $MR_TOOLS_DIR (default ~/.local/mr-tools); put $MR_TOOLS_DIR/bin on PATH.
# .github/actions/tools caches that directory keyed on this file, so a workflow job downloads a
# release only after a pin here changes. Every archive is checked against its sha256 before it is
# unpacked, and a tool already installed at its pinned version is left alone, so a run on a warm
# directory touches no network. On Linux x86_64 it installs all three. On Windows x86_64 (Git's
# bash, as a workflow's `shell: bash` runs there) it installs the SpacetimeDB binaries alone, under
# $MR_TOOLS_DIR/spacetime and not on PATH: only that archive's Windows build is pinned here.
set -euo pipefail

JUST_VERSION=1.58.0
JUST_SHA256=4a5cc2f53e6f0f8c59092a6cc38291eb729d46a7dd95d3ae582008881b84931d
WASM_PACK_VERSION=0.15.0
WASM_PACK_SHA256=c09f971ecaed9a2efc80fdcea7a00ef6b53c7fadc8c57d1f61b53a6aa66b668a
SPACETIME_VERSION=2.16.1
SPACETIME_SHA256=c92c11e33a709584dfbf3d99a0b4af0e489f0a4a23b5a46c2973479697be6988
SPACETIME_WINDOWS_SHA256=071b30b1a0609c3398b9ad5c78db29ca3c4737077369fce6cf0e9d362a6363f1

windows=
case "$(uname -sm)" in
    "Linux x86_64") ;;
    MINGW64_NT-*" x86_64" | MSYS_NT-*" x86_64") windows=1 ;;
    *)
        echo "ci-tools: the pins are Linux and Windows x86_64 archives, this is $(uname -sm)" >&2
        exit 1
        ;;
esac

root="${MR_TOOLS_DIR:-$HOME/.local/mr-tools}"
mkdir -p "$root/bin" "$root/stamp"
tmp="$(mktemp -d)"
trap 'rm -r "$tmp"' EXIT

# Download $1 to $2 and require sha256 $3. curl retries a failed transfer or an HTTP error with
# doubling waits and gives up 5 minutes after the first try, which outlasts a release-host blip; a
# longer outage is what the cache in front of this script is for.
fetch() {
    curl --fail --silent --show-error --location --connect-timeout 20 --max-time 120 \
        --retry 8 --retry-all-errors --retry-max-time 300 --output "$2" "$1"
    echo "$3  $2" | sha256sum --check --quiet -
}

# A stamp records a version of a tool this script installed into $root.
installed() { [ -e "$root/stamp/$1-$2" ]; }
stamp() { touch "$root/stamp/$1-$2"; }

# Checked on every run, warm or cold: a restored directory is trusted only as far as its binaries
# report the pinned versions. $1 is a path under $root, $2 the version.
check() {
    local got
    got="$("$root/$1" --version 2>&1)"
    if [[ "$got" != *"$2"* ]]; then
        echo "ci-tools: $root/$1 does not report version $2: $got" >&2
        exit 1
    fi
    echo "ci-tools: $(basename "$1") $2"
}

if [ -n "$windows" ]; then
    if ! installed spacetime "$SPACETIME_VERSION"; then
        fetch "https://github.com/clockworklabs/SpacetimeDB/releases/download/v$SPACETIME_VERSION/spacetime-x86_64-pc-windows-msvc.zip" \
            "$tmp/spacetime.zip" "$SPACETIME_WINDOWS_SHA256"
        mkdir -p "$root/spacetime"
        # Windows' own tar reads a zip; the one Git ships does not.
        "$(cygpath -u "$SYSTEMROOT")/System32/tar.exe" -xf "$(cygpath -w "$tmp/spacetime.zip")" \
            -C "$(cygpath -w "$root/spacetime")"
        stamp spacetime "$SPACETIME_VERSION"
    fi
    check spacetime/spacetimedb-standalone.exe "$SPACETIME_VERSION"
    exit 0
fi

if ! installed just "$JUST_VERSION"; then
    fetch "https://github.com/casey/just/releases/download/$JUST_VERSION/just-$JUST_VERSION-x86_64-unknown-linux-musl.tar.gz" \
        "$tmp/just.tar.gz" "$JUST_SHA256"
    tar -xzf "$tmp/just.tar.gz" -C "$root/bin" just
    stamp just "$JUST_VERSION"
fi

if ! installed wasm-pack "$WASM_PACK_VERSION"; then
    fetch "https://github.com/rustwasm/wasm-pack/releases/download/v$WASM_PACK_VERSION/wasm-pack-v$WASM_PACK_VERSION-x86_64-unknown-linux-musl.tar.gz" \
        "$tmp/wasm-pack.tar.gz" "$WASM_PACK_SHA256"
    tar -xzf "$tmp/wasm-pack.tar.gz" -C "$root/bin" --strip-components=1 \
        "wasm-pack-v$WASM_PACK_VERSION-x86_64-unknown-linux-musl/wasm-pack"
    stamp wasm-pack "$WASM_PACK_VERSION"
fi

# The release archive holds the CLI and the standalone host. `spacetime start` runs the host that
# sits beside the CLI, so both stay in one directory and `spacetime` is a link to the CLI.
if ! installed spacetime "$SPACETIME_VERSION"; then
    fetch "https://github.com/clockworklabs/SpacetimeDB/releases/download/v$SPACETIME_VERSION/spacetime-x86_64-unknown-linux-gnu.tar.gz" \
        "$tmp/spacetime.tar.gz" "$SPACETIME_SHA256"
    mkdir -p "$root/spacetime"
    tar -xzf "$tmp/spacetime.tar.gz" -C "$root/spacetime"
    ln -sfn ../spacetime/spacetimedb-cli "$root/bin/spacetime"
    stamp spacetime "$SPACETIME_VERSION"
fi

check bin/just "$JUST_VERSION"
check bin/wasm-pack "$WASM_PACK_VERSION"
check bin/spacetime "$SPACETIME_VERSION"
