// The Steam binding the built app loads, checked in place after `just desktop-steamworks`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CACHE, install, loaded, PATCH, SOURCE, target } from './binding.mjs';

const CHECK = fileURLToPath(new URL('./check.mjs', import.meta.url));
const CHECK_TIMEOUT_MS = 30_000;

// The callbacks the published 0.4.0 binary exposes.
const PUBLISHED_CALLBACKS = [
  'PersonaStateChange',
  'SteamServersConnected',
  'SteamServersDisconnected',
  'SteamServerConnectFailure',
  'LobbyDataUpdate',
  'LobbyChatUpdate',
  'P2PSessionRequest',
  'P2PSessionConnectFail',
  'GameLobbyJoinRequested',
  'MicroTxnAuthorizationResponse',
];

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// Runs check.mjs to its end; a run that hangs or cannot start fails here with its own message.
function runCheck(...args) {
  const run = spawnSync(process.execPath, [CHECK, ...args], {
    encoding: 'utf8',
    timeout: CHECK_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  const output = `status ${run.status}, signal ${run.signal}\n${run.stdout}\n${run.stderr}`;
  assert.notEqual(
    run.error?.code,
    'ETIMEDOUT',
    `check.mjs still ran after ${CHECK_TIMEOUT_MS} ms: ${output}`,
  );
  assert.equal(run.error, undefined, `check.mjs could not be run: ${run.error}`);
  return { ...run, lines: run.stdout.split(/\r?\n/), output };
}

// Asserts that every pattern matches a line, each one after the line of the pattern before it.
function assertInOrder({ lines, output }, patterns) {
  let from = 0;
  for (const pattern of patterns) {
    const at = lines.findIndex((line, i) => i >= from && pattern.test(line));
    assert.notEqual(at, -1, `no line matches ${pattern} after line ${from}: ${output}`);
    from = at + 1;
  }
}

// The path on the `binding ` line.
function bindingPath({ lines, output }) {
  const line = lines.find((l) => l.startsWith('binding '));
  assert.ok(line, `no binding line: ${output}`);
  return line.slice('binding '.length);
}

// The count and the names on the `callbacks <n>: ` line.
function callbacks({ lines, output }) {
  const match = lines.map((l) => /^callbacks (\d+): (.*)$/.exec(l)).find(Boolean);
  assert.ok(match, `no callbacks line: ${output}`);
  return { count: Number(match[1]), names: match[2].split(',') };
}

function assertStampIsOurs() {
  const { binary, stamp } = loaded();
  assert.ok(existsSync(binary), `no binary at ${binary}: run just desktop-steamworks`);
  assert.ok(existsSync(stamp), `no stamp at ${stamp}: run just desktop-steamworks`);
  assert.deepEqual(JSON.parse(readFileSync(stamp, 'utf8')), {
    commit: SOURCE.commit,
    patch: sha256(PATCH),
    binary: sha256(binary),
  });
}

if (process.platform === 'linux' || process.platform === 'win32') {
  test('the binary the app loads is stamped with the pinned commit, the patch and its own hash [sws-9.1]', () => {
    assertStampIsOurs();
  });

  test('installing again answers that the binary the app loads is current [sws-9.1]', () => {
    // Without a valid stamp install() would start a real build.
    assertStampIsOurs();
    assert.deepEqual(install(), { outcome: 'current', binary: loaded().binary });
  });

  test('the check passes on the binary the app loads and prints every step in order [sws-9.2]', () => {
    const run = runCheck();
    assertInOrder(run, [
      /^binding /,
      /^callbacks 11: /,
      /^init threw: /,
      /^pump returned$/,
      /^alive 500 ms later$/,
      /^STEAM-BINDING-OK$/,
    ]);
    assert.equal(bindingPath(run), loaded().entry);
    assert.equal(run.status, 0, run.output);
  });

  test('the binary the app loads lists GameOverlayActivated among eleven callbacks [sws-9.2]', () => {
    const { count, names } = callbacks(runCheck());
    assert.ok(names.includes('GameOverlayActivated'), `got ${names}`);
    assert.equal(count, 11);
    assert.equal(names.length, count);
  });
}

if (process.platform === 'linux') {
  test('the published binary fails the same check: no overlay callback, abort at the pump [sws-9.2]', () => {
    const { folder, file, published } = target('linux', 'x64');
    const kept = join(CACHE, 'published', file);
    const remedy = 'run `npm ci` in desktop/, then `just desktop-steamworks`';
    assert.ok(existsSync(kept), `no copy of the published binary at ${kept}: ${remedy}`);
    assert.equal(sha256(kept), published, `${kept} is not the published binary: ${remedy}`);

    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mr-steam-published-')));
    try {
      const real = dirname(loaded().entry);
      const copy = join(tmp, 'desktop', 'node_modules', 'steamworks.js');
      mkdirSync(join(copy, 'dist', folder), { recursive: true });
      for (const rel of ['package.json', 'index.js', join('dist', folder, 'libsteam_api.so')]) {
        copyFileSync(join(real, rel), join(copy, rel));
      }
      copyFileSync(kept, join(copy, 'dist', folder, file));

      const run = runCheck(join(tmp, 'desktop', 'electron', 'dist', 'main.cjs'));
      const path = realpathSync(bindingPath(run));
      assert.ok(path.startsWith(tmp + sep), `the check loaded ${path}, not the copy in ${tmp}`);
      const { count, names } = callbacks(run);
      assert.equal(count, PUBLISHED_CALLBACKS.length);
      assert.deepEqual(names.toSorted(), PUBLISHED_CALLBACKS.toSorted());
      assertInOrder(run, [/^binding /, /^callbacks /, /^init threw: /]);
      assert.ok(!run.lines.includes('pump returned'), run.output);
      assert.ok(!run.lines.includes('STEAM-BINDING-OK'), run.output);
      assert.equal(run.signal, 'SIGABRT', run.output);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
