#!/usr/bin/env node
// Tier-2 validation for ops/observability/** — schema/syntax checks no string predicate can do,
// plus the recording rules' `promtool test rules` unit test.
//
// Runs each upstream validator through THE PINNED IMAGE the stack actually deploys, so what is
// checked is the exact version that will run. Every check is skip-guarded: if docker is absent
// the check reports `skipped` explicitly and loudly. It NEVER silently passes — a skip and a
// pass are different words here on purpose (the `bindings-drift.eval.mjs` idiom).
//
// Tier 1 (the real gate, `checks/stack-config-checks.test.mjs`) is pure text predicates and runs
// with no dependencies at all. This file is the complement, not a replacement.
//
// One check asks instead of validating: the built Caddy image runs the real Caddyfile on a
// loopback port, in front of a stand-in upstream, and is asked from every origin that matters
// which page it allows (`ingestOriginProbes`, judged by `ingestOriginFailures`), and each answer
// must be the one a browser needs: the ingest's own to a preflight, the upstream's to a post
// (`ingestReachFailures`). The same questions are then put to a copy of the Caddyfile that lets
// the upstream's own allowance through, which must fail them: a check that cannot fail proves
// nothing. It reaches no deployed ingest.
//
// Usage:  node ops/observability/validate.mjs [--require-docker]
//
//   (no flag)         docker absent → one `skipped` result, exit 0 (the laptop path).
//   --require-docker  docker absent → one `fail` result, exit 1 (the CI path: a gate that
//                     reports `skipped` and exits 0 is a gate that passes while checking
//                     nothing).
//   anything else     usage on stderr, exit 64 (EX_USAGE), before any docker work.
//
// The module body does nothing at import time: all work lives in `main(argv)`, which resolves
// with an exit code rather than calling process.exit, so a suite can drive it in-process.

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const OPS_DIR = import.meta.dirname;
const COMPOSE_FILE = path.join(OPS_DIR, 'docker-compose.yml');

// Dummy values for the `:?`-required variables so `docker compose config` can render without a
// real .env. These are placeholders for a SYNTAX check — they are never used to run anything.
// Held in a named constant rather than written inline: `scripts/check-secrets.mjs` flags any
// `password|secret|key`-shaped identifier followed by a quoted 8+ character literal, and would
// (correctly, by its own rules) fire on an inline placeholder here. The indirection keeps the
// repo-wide scanner honest instead of teaching anyone to ignore it.
const PLACEHOLDER = 'validate-only-authenticates-nothing';

const RENDER_ENV = {
  ...process.env,
  MR_SPACETIME_DATA_DIR: '/var/lib/spacetime',
  GF_SECURITY_ADMIN_PASSWORD: PLACEHOLDER,
  MR_ALERT_WEBHOOK_URL: 'http://127.0.0.1:9999/validate-only',
  MR_GRAFANA_BASIC_AUTH_HASH: PLACEHOLDER,
};

const USAGE = 'usage: node ops/observability/validate.mjs [--require-docker]';

/** The only statuses a result may carry. An ALLOWLIST, deliberately — see summarize(). */
const ALLOWED_STATUSES = ['pass', 'fail', 'skipped'];

function hasDocker() {
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function run(label, file, args, options) {
  try {
    execFileSync(file, args, { cwd: OPS_DIR, stdio: 'pipe', ...options });
    return { label, status: 'pass', detail: 'ok' };
  } catch (err) {
    const stderr = err.stderr ? err.stderr.toString().trim() : '';
    const stdout = err.stdout ? err.stdout.toString().trim() : '';
    return { label, status: 'fail', detail: (stderr || stdout || err.message).slice(0, 800) };
  }
}

/**
 * Run a pinned image's own validator over ops/observability mounted read-only at /work.
 * `extraMounts` adds additional read-only mount points for configs whose internal references are
 * absolute container paths (prometheus.yml's `rule_files:` points at its DEPLOYED location, so
 * validating it requires that path to resolve — rewriting the config to suit the validator would
 * be checking a file the stack never runs).
 *
 * Every mount SOURCE is OPS_DIR itself: an argv recorder cannot see cwd, so the mount source is
 * the only thing in the invocation that proves which config tree was actually read.
 */
function inImage(label, image, argv, extraMounts = []) {
  const mounts = [`${OPS_DIR}:/work:ro`, ...extraMounts.map((m) => `${OPS_DIR}:${m}:ro`)];
  return run(label, 'docker', [
    'run',
    '--rm',
    '--network',
    'none',
    ...mounts.flatMap((m) => ['-v', m]),
    '-w',
    '/work',
    '--entrypoint',
    argv[0],
    image,
    ...argv.slice(1),
  ]);
}

export const IMAGES = {
  prometheus:
    'prom/prometheus:v3.13.2@sha256:1147c92841726a6fef55fe6124491d6f85480f8de204f7d420304ca5bbd0a8f7',
  alloy:
    'grafana/alloy:v1.18.1@sha256:754409730f1a4ed9781f8a2ea3b6a8c55750ee125a267ecf8fb449f9a25c109a',
  loki: 'grafana/loki:3.7.6@sha256:83c76da7858a8f4f88117ac521864ac33896fdae7a352a1df4068556e7513f64',
  tempo:
    'grafana/tempo:2.10.7@sha256:6616b00287a4d7001951b5de117828ad5c6f93744935c1b7a5e044736373352c',
};

/**
 * The non-vacuity floor: one check per pinned image, plus the four that are not image-pinned
 * (`docker compose config`, the Caddy image build, `caddy validate` and the ingest's origin
 * answers). It is a floor, not the
 * check count: the Prometheus image runs three checks, so a full run reports more. DERIVED from
 * IMAGES rather than hand-typed, because a second hand-maintained constant is exactly the thing
 * that silently drifts down as checks are deleted.
 */
export const EXPECTED_MIN_CHECKS = Object.keys(IMAGES).length + 4;

const CADDY_VALIDATE_TAG = 'mr-caddy-validate:local';

/**
 * Caddy needs a parseable bcrypt hash to adapt the Caddyfile, so one is GENERATED here at run
 * time rather than committed. A committed hash-shaped literal would be a standing false positive
 * for the repo's secret scanners (gitleaks runs remote-only, so it would red CI after the push),
 * and there is no reason to persist a value that authenticates nothing.
 *
 * THROWS on failure. It is called from a statement, never from inside a `run(...)` argument list:
 * as an argument expression its throw escapes run()'s try/catch entirely and kills the whole
 * validator with an unhandled exception — no result, no report line, nothing for summarize() to
 * see. The caller converts a throw into a `fail` result instead.
 */
function throwawayBcrypt() {
  const out = execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint',
      'caddy',
      CADDY_VALIDATE_TAG,
      'hash-password',
      '--plaintext',
      PLACEHOLDER,
    ],
    { stdio: 'pipe' },
  );
  return out.toString().trim();
}

/**
 * Reduce a result list to an exit code, applying five rules IN ORDER:
 *
 *   1. status allowlist — anything not exactly pass|fail|skipped → 1 (fail-closed: a blacklist
 *      lets `n/a`, `Skipped`, `failed` and a missing key through);
 *   2. any `fail`                                               → 1;
 *   3. any `skipped` while requireDocker                        → 1, reason names the label(s);
 *   4. no skips and fewer than EXPECTED_MIN_CHECKS results      → 1 (the shrink floor);
 *   5. otherwise                                                → 0.
 */
export function summarize(results, { requireDocker = false } = {}) {
  const list = Array.isArray(results) ? results : [];
  let failed = 0;
  let skipped = 0;
  const skippedLabels = [];
  const unknown = [];

  for (const result of list) {
    const status = result && typeof result.status === 'string' ? result.status : '';
    const label = result && typeof result.label === 'string' ? result.label : '<unlabelled>';
    if (ALLOWED_STATUSES.indexOf(status) === -1) {
      unknown.push(`${label} (status: ${String(result ? result.status : undefined)})`);
    } else if (status === 'fail') {
      failed++;
    } else if (status === 'skipped') {
      skipped++;
      skippedLabels.push(label);
    }
  }

  if (unknown.length > 0) {
    return {
      exitCode: 1,
      failed,
      skipped,
      reason:
        `unrecognised check status on ${unknown.join(', ')} — the status vocabulary is an ` +
        `allowlist (${ALLOWED_STATUSES.join('|')}), so an unknown status is a failure`,
    };
  }
  if (failed > 0) {
    return { exitCode: 1, failed, skipped, reason: `${failed} check(s) failed` };
  }
  if (skipped > 0 && requireDocker) {
    return {
      exitCode: 1,
      failed,
      skipped,
      reason:
        `--require-docker was passed but ${skipped} check(s) were skipped: ` +
        `${skippedLabels.join(', ')}`,
    };
  }
  if (skipped === 0 && list.length < EXPECTED_MIN_CHECKS) {
    return {
      exitCode: 1,
      failed,
      skipped,
      reason:
        `only ${list.length} check(s) ran, below the floor of ${EXPECTED_MIN_CHECKS} — ` +
        'a shrunken check set is not a green one',
    };
  }
  return { exitCode: 0, failed, skipped, reason: '' };
}

/** The desktop app's game page origin, which the ingest answers beside the configured one. */
export const DESKTOP_ORIGIN = 'mr://app';

const PROBE_METHODS = ['OPTIONS', 'POST'];

/**
 * Every request the origin check makes of an ingest whose configured origin is `configured`, as
 * `{ origin, method }` (`origin` undefined: a request with no Origin). Each origin is asked as a
 * preflight and as the post: the two pages that are allowed, no Origin, and origins that differ
 * from an allowed one by a suffix, a prefix, letter case, a trailing slash or a port, a list that
 * begins with an allowed one, plus `null`, `*` and a stranger. A configured `*` is no page's
 * origin, so nothing is derived from it.
 */
export function ingestOriginProbes(configured) {
  const origins = new Set([
    ...(configured === '*'
      ? []
      : [
          configured,
          `${configured}.evil.example`,
          `evil${configured}`,
          configured.toUpperCase(),
          `${configured}/`,
        ]),
    DESKTOP_ORIGIN,
    undefined,
    'mr://app.evil',
    'evilmr://app',
    'MR://APP',
    'mr://app/',
    'mr://app:443',
    'mr://app, https://evil.example',
    'null',
    '*',
    'https://evil.example',
  ]);
  return [...origins].flatMap((origin) => PROBE_METHODS.map((method) => ({ origin, method })));
}

/**
 * Why `answers` are not what the ingest must answer, one line each; `[]` when they are right.
 * An answer is `{ origin, method, allowOrigin, vary, otherAccessControl }`: every
 * `Access-Control-Allow-Origin` value of the response, every `Vary` value, and the lower-case
 * names of its other `access-control-*` headers.
 *
 * For each request of `ingestOriginProbes(configured)`: an answer must be there; the configured
 * origin and the desktop page's get exactly their own origin, once; every other origin, and no
 * Origin, gets none; every answer varies on Origin and none allows credentials. With `*`
 * configured no page origin but the desktop's is allowed, and the answer to the origin `*`
 * itself, which no page has, is not judged for its allowance.
 */
export function ingestOriginFailures(configured, answers) {
  const given = Array.isArray(answers) ? answers : [];
  const failures = [];
  for (const { origin, method } of ingestOriginProbes(configured)) {
    const asked = `${method} from ${origin === undefined ? 'no Origin' : `Origin ${origin}`}`;
    const answer = given.find((a) => a.origin === origin && a.method === method);
    if (answer === undefined) {
      failures.push(`${asked}: not asked`);
      continue;
    }
    const allowed = Array.isArray(answer.allowOrigin) ? answer.allowOrigin : [];
    const said = JSON.stringify(allowed);
    const isPage = origin === DESKTOP_ORIGIN || (configured !== '*' && origin === configured);
    if (isPage) {
      if (allowed.length !== 1 || allowed[0] !== origin) {
        failures.push(`${asked}: must be allowed as itself, once; the answer allows ${said}`);
      }
    } else if (allowed.length !== 0 && !(configured === '*' && origin === '*')) {
      failures.push(`${asked}: must be given no allowance; the answer allows ${said}`);
    }
    const varies = (Array.isArray(answer.vary) ? answer.vary : [])
      .flatMap((value) => String(value).split(','))
      .some((value) => value.trim().toLowerCase() === 'origin');
    if (!varies) failures.push(`${asked}: the answer has no Vary: Origin`);
    const others = Array.isArray(answer.otherAccessControl) ? answer.otherAccessControl : [];
    if (others.includes('access-control-allow-credentials')) {
      failures.push(`${asked}: the answer allows credentials`);
    }
  }
  return failures;
}

/** Whether `allowHeaders`, the values of an answer's `Access-Control-Allow-Headers`, let a page
 *  send the request header `content-type`: one of the names listed is it, or is `*`. */
function allowsContentType(allowHeaders) {
  return (Array.isArray(allowHeaders) ? allowHeaders : [])
    .flatMap((value) => String(value).split(','))
    .map((name) => name.trim().toLowerCase())
    .some((name) => name === 'content-type' || name === '*');
}

/**
 * Why `answers` (those of `ingestOriginFailures`, each with the response's `status`, whether its
 * body was the stand-in `upstream`'s, and its `allowHeaders`) are not the answers a browser's
 * export needs, one line per wrong answer; `[]` when they are right. The ingest answers a
 * preflight itself, with 204, and one that allows its origin also allows the `content-type`
 * request header, which the export sends; a post goes through to the upstream, whose 200 comes
 * back.
 */
export function ingestReachFailures(answers) {
  if (!Array.isArray(answers)) return [];
  const failures = [];
  for (const { origin, method, status, upstream, allowOrigin, allowHeaders } of answers) {
    const asked = `${method} from ${origin === undefined ? 'no Origin' : `Origin ${origin}`}`;
    if (method === 'OPTIONS') {
      if (status !== 204) {
        failures.push(`${asked}: answered ${status}; must be the ingest's own 204`);
      } else if (
        Array.isArray(allowOrigin) &&
        allowOrigin.length > 0 &&
        !allowsContentType(allowHeaders)
      ) {
        failures.push(`${asked}: the answer does not allow the request header content-type`);
      }
    } else if (status !== 200 || upstream !== true) {
      const by = upstream === true ? '' : ' by another than the upstream';
      failures.push(`${asked}: answered ${status}${by}; must be the upstream's 200`);
    }
  }
  return failures;
}

/** The origins the real Caddyfile is configured with for the check: a page's, and `*`, which is
 *  no page's and tells a comparison for equality from a matcher that reads it as a wildcard. */
export const INGEST_CHECK_ORIGINS = Object.freeze(['https://localhost:5173', '*']);
/** The origin the stand-in upstream allows in its own answer, which the ingest must not pass on. */
export const UPSTREAM_ORIGIN = 'https://upstream.invalid';

/**
 * Every failure of the check, `[]` when it passes. `ask(configured, control)` resolves with the
 * answers of an ingest configured with the origin `configured`; `control` asks the one that passes
 * the upstream's own allowance on. Each configured origin's answers are judged for the origins
 * allowed and for what a browser's export needs. The control's answers are judged the same way
 * and must be failed for the upstream's origin: a check that cannot fail proves nothing.
 */
export async function ingestCheckFailures(ask) {
  const judged = (configured, answers) => [
    ...ingestOriginFailures(configured, answers),
    ...ingestReachFailures(answers),
  ];
  const failures = [];
  for (const configured of INGEST_CHECK_ORIGINS) {
    const lines = judged(configured, await ask(configured, false));
    failures.push(...lines.map((line) => `configured ${configured}: ${line}`));
  }
  const [first] = INGEST_CHECK_ORIGINS;
  if (!judged(first, await ask(first, true)).some((line) => line.includes(UPSTREAM_ORIGIN))) {
    failures.push(
      "control: an ingest that passes the upstream's allowance on was not failed for it",
    );
  }
  return failures;
}

/** The body only the stand-in upstream answers with. */
const UPSTREAM_BODY = 'mr-validate-upstream';
/** The line of the Caddyfile that drops the upstream's allowance; the control runs without it. */
const UPSTREAM_ALLOWANCE_DROPPED = 'header_down -Access-Control-*';
/** What the container runs: the stand-in upstream, which answers with headers of its own that the
 *  ingest must not pass on, and the ingest in front of it, on the real Caddyfile or, for the
 *  `control`, on a copy without the line above. The ingest ends by itself after two minutes, so a
 *  check that was interrupted leaves no container behind for longer. */
const ingestCommand = (control) =>
  `caddy respond --listen 127.0.0.1:4318 --status 200 --body ${UPSTREAM_BODY} ` +
  `--header "Access-Control-Allow-Origin: ${UPSTREAM_ORIGIN}" ` +
  '--header "Access-Control-Allow-Credentials: true" & ' +
  (control
    ? `grep -vF -e '${UPSTREAM_ALLOWANCE_DROPPED}' /work/Caddyfile > /tmp/Caddyfile && ` +
      'exec timeout 120 caddy run --config /tmp/Caddyfile --adapter caddyfile'
    : 'exec timeout 120 caddy run --config /work/Caddyfile --adapter caddyfile');
const INGEST_HOST = 'otlp.localhost';
// The tries and one run's requests (32 at most) stay under the Caddyfile's 120 a minute for one
// address, so no answer is the rate limit's.
const INGEST_READY_TRIES = 80;
const INGEST_READY_GAP_MS = 250;

/** Ask the ingest published on loopback `port` as a page at `origin` would, and read its answer. */
function askIngest(port, { origin, method }) {
  const headers = { Host: `${INGEST_HOST}:8443` };
  if (origin !== undefined) headers.Origin = origin;
  if (method === 'OPTIONS') {
    headers['Access-Control-Request-Method'] = 'POST';
    headers['Access-Control-Request-Headers'] = 'content-type';
  } else {
    headers['Content-Type'] = 'application/json';
  }
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: '127.0.0.1',
        port,
        servername: INGEST_HOST,
        // The image's own internal authority signed the certificate; nothing here is secret.
        rejectUnauthorized: false,
        method,
        path: '/v1/metrics',
        headers,
        timeout: 5000,
      },
      (response) => {
        const body = [];
        response.on('data', (chunk) => body.push(chunk));
        response.on('end', () => {
          const sent = response.headersDistinct;
          resolve({
            origin,
            method,
            status: response.statusCode,
            upstream: Buffer.concat(body).toString() === UPSTREAM_BODY,
            allowOrigin: sent['access-control-allow-origin'] ?? [],
            allowHeaders: sent['access-control-allow-headers'] ?? [],
            vary: sent.vary ?? [],
            otherAccessControl: Object.keys(sent).filter(
              (name) =>
                name.startsWith('access-control-') && name !== 'access-control-allow-origin',
            ),
          });
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('the ingest did not answer in time')));
    request.on('error', reject);
    if (method === 'POST') request.write('{}');
    request.end();
  });
}

/** The answers of the Caddyfile (of its `control` copy, when asked), run with `configured` as its
 *  origin in front of the stand-in upstream, on a port published on loopback alone. */
async function ingestAnswersFor(configured, hash, name, control) {
  execFileSync(
    'docker',
    [
      'run',
      '--detach',
      '--rm',
      '--name',
      name,
      '--publish',
      '127.0.0.1::8443',
      // Inside the container: the published port reaches it on the container's own address.
      '-e',
      'MR_CADDY_BIND_ADDR=0.0.0.0',
      '-e',
      'MR_GRAFANA_BASIC_AUTH_USER=operator',
      '-e',
      `MR_GRAFANA_BASIC_AUTH_HASH=${hash}`,
      '-e',
      `MR_OTLP_ALLOWED_ORIGIN=${configured}`,
      '-v',
      `${OPS_DIR}:/work:ro`,
      '--entrypoint',
      'sh',
      CADDY_VALIDATE_TAG,
      '-c',
      ingestCommand(control),
    ],
    { stdio: 'pipe' },
  );
  try {
    const published = execFileSync('docker', ['port', name, '8443/tcp'], { stdio: 'pipe' });
    const port = Number(published.toString().split('\n')[0].split(':').pop());
    // Ready once a post comes back from the upstream: the ingest and the stand-in are both up.
    let ready = false;
    for (let tries = 0; tries < INGEST_READY_TRIES && !ready; tries += 1) {
      try {
        const answer = await askIngest(port, { origin: undefined, method: 'POST' });
        ready = answer.status === 200 && answer.upstream;
      } catch {
        // Not listening yet.
      }
      if (!ready) await sleep(INGEST_READY_GAP_MS);
    }
    if (!ready) {
      const run = control ? 'control, configured' : 'configured';
      throw new Error(`${run} ${configured}: no post reached the upstream`);
    }
    const answers = [];
    for (const probe of ingestOriginProbes(configured)) answers.push(await askIngest(port, probe));
    return answers;
  } finally {
    try {
      execFileSync('docker', ['stop', '--time', '1', name], { stdio: 'pipe' });
    } catch {
      // Already gone: `--rm` removed it when its process ended.
    }
  }
}

/** Which pages the real Caddyfile allows, asked of the built image on loopback; and, as the
 *  control, of the same file without the line that drops the upstream's allowance. */
async function ingestOriginCheck(hash) {
  const label = 'caddy ingest origins';
  try {
    const caddyfile = readFileSync(path.join(OPS_DIR, 'Caddyfile'), 'utf8');
    if (!caddyfile.includes(UPSTREAM_ALLOWANCE_DROPPED)) {
      const detail = `control: the Caddyfile has no \`${UPSTREAM_ALLOWANCE_DROPPED}\``;
      return { label, status: 'fail', detail };
    }
    let runs = 0;
    const failures = await ingestCheckFailures((configured, control) => {
      runs += 1;
      return ingestAnswersFor(configured, hash, `mr-caddy-origins-${process.pid}-${runs}`, control);
    });
    return failures.length === 0
      ? { label, status: 'pass', detail: 'ok' }
      : { label, status: 'fail', detail: failures.join('; ').slice(0, 800) };
  } catch (err) {
    const stderr = err.stderr ? err.stderr.toString().trim() : '';
    return { label, status: 'fail', detail: (stderr || err.message).slice(0, 800) };
  }
}

/** Every tool-backed check, in order. Only reached when docker is available. */
async function runDockerChecks() {
  const results = [
    // `-f <absolute path>` deliberately, not a bare filename plus a cwd: the absolute path is
    // the only part of a compose invocation that proves WHICH file was rendered (and it closes
    // the `COMPOSE_FILE=harmless.yml` environment bypass).
    run('docker compose config', 'docker', ['compose', '-f', COMPOSE_FILE, 'config', '--quiet'], {
      env: RENDER_ENV,
    }),
    inImage(
      'promtool check config',
      IMAGES.prometheus,
      ['promtool', 'check', 'config', 'prometheus.yml'],
      ['/etc/prometheus'],
    ),
    inImage('promtool check rules', IMAGES.prometheus, [
      'promtool',
      'check',
      'rules',
      'rules/recording.rules.yml',
    ]),
    // The recording rules' behaviour over fixture series, beside their syntax check above.
    inImage('promtool test rules', IMAGES.prometheus, [
      'promtool',
      'test',
      'rules',
      'rules/recording.rules.test.yml',
    ]),
    inImage('alloy fmt', IMAGES.alloy, ['alloy', 'fmt', 'alloy/config.alloy']),
    inImage('loki verify-config', IMAGES.loki, [
      'loki',
      '-verify-config',
      '-config.file=loki/loki-config.yml',
    ]),
    // The Tempo image is distroless: no shell, and the binary lives at /tempo (not on PATH).
    inImage('tempo verify-config', IMAGES.tempo, [
      '/tempo',
      '-config.verify',
      '-config.file=tempo/tempo-config.yml',
    ]),
  ];

  // Caddy is the one BUILT image, so its validator needs the build first (cached after the
  // first run). This is the only check that proves `rate_limit` is actually compiled into the
  // binary: an uncompiled plugin makes the directive unrecognized and validation fails, so a
  // silently-stock Caddy cannot pass while the Caddyfile claims a rate limit.
  const build = run('caddy image build', 'docker', [
    'build',
    '--quiet',
    '--tag',
    CADDY_VALIDATE_TAG,
    OPS_DIR,
  ]);
  results.push(build);
  if (build.status !== 'pass') return results;

  // Hoisted OUT of the `run(...)` argument list below so a throw here becomes a reported `fail`
  // instead of an unhandled exception that bypasses the report entirely.
  let hash = '';
  let hashError = null;
  try {
    hash = throwawayBcrypt();
  } catch (err) {
    hashError = err;
  }
  if (hashError !== null) {
    const stderr = hashError.stderr ? hashError.stderr.toString().trim() : '';
    results.push({
      label: 'caddy validate',
      status: 'fail',
      detail: `could not generate the throwaway bcrypt hash: ${(stderr || hashError.message).slice(
        0,
        800,
      )}`,
    });
    return results;
  }

  results.push(
    run('caddy validate', 'docker', [
      'run',
      '--rm',
      '--network',
      'none',
      '-e',
      'MR_CADDY_BIND_ADDR=127.0.0.1',
      '-e',
      'MR_GRAFANA_BASIC_AUTH_USER=operator',
      // A syntactically valid throwaway bcrypt hash. Not a credential: it authenticates
      // nothing, and Caddy only needs a parseable hash to adapt the config.
      '-e',
      `MR_GRAFANA_BASIC_AUTH_HASH=${hash}`,
      '-e',
      'MR_OTLP_ALLOWED_ORIGIN=https://localhost:5173',
      '-v',
      `${OPS_DIR}:/work:ro`,
      '--entrypoint',
      'caddy',
      CADDY_VALIDATE_TAG,
      'validate',
      '--config',
      '/work/Caddyfile',
      '--adapter',
      'caddyfile',
    ]),
  );
  results.push(await ingestOriginCheck(hash));
  return results;
}

/**
 * Parse argv, run the checks, print the report, and resolve with the exit code.
 *
 * Argv validation runs BEFORE hasDocker(): a validator that pulls 1.6 GB of images and only then
 * complains about its own flags is not argv validation.
 */
export async function main(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let requireDocker = false;
  if (args.length === 1 && args[0] === '--require-docker') {
    requireDocker = true;
  } else if (args.length !== 0) {
    console.error(`validate.mjs: unrecognised argument(s): ${args.join(' ')}`);
    console.error(USAGE);
    return 64;
  }

  const results = [];
  if (hasDocker()) {
    results.push(...(await runDockerChecks()));
  } else {
    // ONE result, one status word, one printer. Under --require-docker the status is `fail`,
    // so the run can never print a false-comfort `validate SKIPPED:` line beside exit 1.
    results.push({
      label: 'all tool-backed checks',
      status: requireDocker ? 'fail' : 'skipped',
      detail: requireDocker
        ? 'docker is not available and --require-docker was passed — Tier-2 validation did NOT ' +
          'run, and a run that checked nothing is not a pass'
        : 'docker is not available — Tier-2 validation did NOT run (this is not a pass); pass ' +
          '--require-docker to make this fatal',
    });
  }

  const summary = summarize(results, { requireDocker });
  for (const result of results) {
    const line = `validate ${result.status.toUpperCase()}: ${result.label}`;
    console.log(result.status === 'pass' ? line : `${line} — ${result.detail}`);
  }
  console.log(
    `\nvalidate.mjs: ${results.length} check(s), ${summary.failed} failed, ${summary.skipped} skipped`,
  );
  console.log(`(config root: ${path.relative(process.cwd(), OPS_DIR) || '.'})`);
  if (summary.exitCode !== 0) console.error(`validate.mjs: ${summary.reason}`);
  return summary.exitCode;
}

/**
 * True only when this file is the process entry point.
 *
 * `import.meta.main` needs Node >= 24.2 and is `undefined` below that (the default `node` on a
 * developer box here is 18), so the fallback is required or main() would never run. The fallback
 * uses realpathSync — NOT path.resolve — because `import.meta.url` is realpath-resolved by the
 * ESM loader: a symlinked script, or a symlinked PARENT directory, makes a resolve-only
 * comparison unequal, the guard skips main(), and the process exits 0. That false green looks
 * exactly like success.
 */
function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exit(await main(process.argv.slice(2)));
