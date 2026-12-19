import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bareLoopbackAdvice,
  isLoopbackServer,
  ownerRefusal,
} from '../../scripts/local-host-login.mjs';

// A dev_reducers build may only reach a loopback server and never the playtest database: the
// publish runs with --delete-data, and the dev reducers grant bait and expire tactical windows
// for any caller. The playtest recipes' default database is always refused, and so is
// `playtestDb` (MR_PLAYTEST_DB) when it names another. `local` is the CLI's alias; any other
// server must be 127.0.0.1 or localhost, bare or as an http(s) URL. The CLI resolves `local`
// through its own config, so a `local` remapped to a remote server is not caught here.
// Literal regexes only (Semgrep detect-non-literal-regexp).
export function assertDevPublishTarget(
  server: string,
  db: string,
  devWasm: string | undefined,
  playtestDb?: string,
): void {
  if (devWasm === undefined) return;
  const loopback =
    server === 'local' ||
    /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/.*)?$/i.test(server);
  if (!loopback) {
    throw new Error(
      `refusing to publish the dev_reducers build to server ${server} (database ${db}): the server is not local, 127.0.0.1 or localhost`,
    );
  }
  const playtestDbs = ['monster-realm-playtest', playtestDb?.trim().toLowerCase()];
  if (playtestDbs.includes(db.toLowerCase())) {
    throw new Error(
      `refusing to publish the dev_reducers build to database ${db} on server ${server}: it is the playtest database`,
    );
  }
}

// M5 e2e preconditions: republish the module with --delete-data so each
// suite run starts from a KNOWN world (zero players). Server is `local` by default;
// CI points STDB_SERVER at the containerized spacetime (M5b). Runs from client/.
// A loopback server is logged in to first, as the identity that host issued
// (scripts/local-host-login.mjs): XDG_CONFIG_HOME then names that host's CLI config
// for the publish and for every spec's `spacetime` call, as Playwright starts the
// workers with this process's environment. A loopback host named without a scheme
// (`127.0.0.1:3000`), or by any other loopback spelling (another 127.0.0.0/8 address,
// `0.0.0.0`, `[::]`, `[::ffff:127.x.x.x]`, `localhost.`, a loopback URL with userinfo),
// is refused before any command: it would otherwise publish on the operator's login.
// The publish output streams to this process's stdout (a cargo build can take minutes)
// and is kept in a temp file, so a publish refused because
// another identity owns the database fails naming it, with no retry and no delete.
export default function globalSetup(): void {
  const server = process.env.STDB_SERVER ?? 'local';
  // Integration-runtime isolation: db name env-driven (default unchanged),
  // aligned with the client's VITE_STDB_DB, so a concurrent suite targets a
  // distinct db — its --delete-data then resets only that db, not a sibling run's.
  const db = process.env.VITE_STDB_DB ?? 'monster-realm';
  // Both values are interpolated into a shell string below — reject anything
  // outside their legitimate shapes (literal regexes only).
  if (!/^[A-Za-z0-9:/._-]+$/.test(server)) {
    throw new Error(`STDB_SERVER contains characters outside [A-Za-z0-9:/._-]: ${server}`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(db)) {
    throw new Error(`VITE_STDB_DB contains characters outside [A-Za-z0-9_-]: ${db}`);
  }
  // 13.5h dev_reducers publish point: CI pre-builds the module wasm
  // with `--features dev_reducers` and points MR_DEV_MODULE_WASM at the artifact;
  // when set, publish that binary via --bin-path (double-quoted — path-with-spaces
  // hygiene). Local runs without the var publish from --module-path and name
  // `open_join` for the build: the suite's players join anonymously, and a build
  // that names no feature admits nobody. That build holds no dev reducer.
  const devWasm = process.env.MR_DEV_MODULE_WASM;
  // Parse-don't-validate at the boundary: the value is interpolated into a shell
  // string, so reject anything outside a conservative path charset (spaces OK —
  // the interpolation double-quotes; quotes/backticks/$ etc. are NOT). Literal
  // regex, never new RegExp(dynamic) — Semgrep detect-non-literal-regexp.
  // Set-but-empty is a misconfiguration: silently falling back to the non-dev
  // publish would defeat the CI wiring this var exists for — fail loud instead.
  if (devWasm !== undefined && devWasm === '') {
    throw new Error('MR_DEV_MODULE_WASM is set but empty — unset it or point it at the dev wasm');
  }
  if (devWasm !== undefined && !/^[A-Za-z0-9/._ -]+$/.test(devWasm)) {
    throw new Error(
      `MR_DEV_MODULE_WASM contains characters outside [A-Za-z0-9/._ -]: ${JSON.stringify(devWasm)}`,
    );
  }
  const advice = bareLoopbackAdvice(server);
  if (advice !== null) throw new Error(`STDB_SERVER: ${advice}`);
  assertDevPublishTarget(server, db, devWasm, process.env.MR_PLAYTEST_DB);
  const moduleArg = devWasm
    ? `--bin-path "${devWasm}"`
    : '--module-path ../server-module --build-options="--features open_join"';
  if (isLoopbackServer(server)) {
    const home = String(
      execSync(`node ../scripts/local-host-login.mjs ${server}`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
      }),
    ).trim();
    if (home === '') throw new Error(`the login to ${server} printed no config home`);
    process.env.XDG_CONFIG_HOME = home;
  }
  // bash for `pipefail`: the command's status is the publish's, not tee's.
  const captureDir = mkdtempSync(join(tmpdir(), 'mr-e2e-publish-'));
  const capture = join(captureDir, 'publish.log');
  try {
    execSync(
      `set -o pipefail; spacetime publish -s ${server} ${moduleArg} --delete-data -y ${db} 2>&1 | tee "$MR_E2E_PUBLISH_LOG"`,
      {
        shell: '/bin/bash',
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, MR_E2E_PUBLISH_LOG: capture },
      },
    );
  } catch (e) {
    let out = '';
    try {
      out = readFileSync(capture, 'utf8');
    } catch {
      // The shell failed before tee opened the file.
    }
    const refusal = ownerRefusal(out, db, server);
    if (refusal !== null) throw new Error(refusal);
    throw e;
  } finally {
    rmSync(captureDir, { recursive: true, force: true });
  }
}
