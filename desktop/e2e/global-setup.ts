// The world the desktop e2e joins: a loopback `spacetimedb-standalone` with its own data
// directory and keys, the module published with `open_join` as the client's own e2e does. The
// host is started here and stopped by the returned teardown, so a run needs no server of its own
// and touches no other run's data.

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, openSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
/** Not the development database's name, which a production client refuses. */
const DB = 'mr-desktop-e2e';

/** A loopback port nothing listens on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address !== null
          ? resolve(address.port)
          : reject(new Error('no port was assigned')),
      );
    });
  });
}

/** `spacetimedb-standalone`, from the directory of the `spacetime` CLI on PATH. */
function standaloneBinary(): string {
  const pathKey = 'spacetime Path: ';
  const line = execFileSync('spacetime', ['--version'], { encoding: 'utf8' })
    .split('\n')
    .find((l) => l.startsWith(pathKey));
  if (line === undefined) throw new Error('`spacetime --version` prints no path');
  return join(dirname(line.slice(pathKey.length).trim()), 'spacetimedb-standalone');
}

async function answers(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fetch(url);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`no SpacetimeDB answered at ${url}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

export default async function globalSetup(): Promise<() => void> {
  const root = mkdtempSync(join(tmpdir(), 'mr-desktop-e2e-'));
  const port = await freePort();
  const server = `http://127.0.0.1:${port}`;
  const log = openSync(join(root, 'host.log'), 'a');
  const host = spawn(
    standaloneBinary(),
    [
      'start',
      '--data-dir',
      join(root, 'data'),
      '--jwt-pub-key-path',
      join(root, 'keys', 'id_ecdsa.pub'),
      '--jwt-priv-key-path',
      join(root, 'keys', 'id_ecdsa'),
      '--listen-addr',
      `127.0.0.1:${port}`,
    ],
    { stdio: ['ignore', log, log] },
  );
  // A host that could not start at all (no binary) fails the setup at once.
  const unstarted = new Promise<never>((_resolve, reject) => host.once('error', reject));
  unstarted.catch(() => undefined);
  const stop = (): void => {
    host.kill();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    await Promise.race([answers(`${server}/`, 60_000), unstarted]);
    // Published as the identity this host issued, kept in a CLI config of its own.
    const home = execFileSync('node', [join(REPO, 'scripts', 'local-host-login.mjs'), server], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }).trim();
    if (home === '') throw new Error(`the login to ${server} printed no config home`);
    process.env.XDG_CONFIG_HOME = home;
    execFileSync(
      'spacetime',
      [
        'publish',
        '-s',
        server,
        '--module-path',
        join(REPO, 'server-module'),
        '--build-options=--features open_join',
        '-y',
        DB,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    );
  } catch (error) {
    stop();
    throw error;
  }
  process.env.MR_DESKTOP_URI = `ws://127.0.0.1:${port}`;
  process.env.MR_DESKTOP_DB = DB;
  // What client/e2e/stdb.ts reads the server and database from.
  process.env.STDB_SERVER = server;
  process.env.VITE_STDB_DB = DB;
  return stop;
}
