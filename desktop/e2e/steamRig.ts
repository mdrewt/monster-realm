// What the Steam sign-in spec stands on, started and stopped by the spec itself: the official
// server the e2e build names (a loopback `spacetimedb-standalone` of its own, with the module
// that admits only players who own the game and trusts the dev issuer), the account service with
// its Steam fake (./steamIssuer.mjs), and the control files of the stand-in Steam client the app
// is started with (./steamFake.cjs). The addresses are fixed, because the app's build names them:
// `just desktop-e2e` builds the app with them and passes the same values to this run.

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqlRows } from '../../client/e2e/stdb';

/** What Steam is to the app: running as a player who owns the game, running as one who does
 *  not, or not running. */
export type SteamState = 'owner' | 'stranger' | 'not-running';

export interface SteamRig {
  /** The official server the e2e build names. */
  readonly uri: string;
  readonly db: string;
  /** Write a new control file for the stand-in Steam client and answer its path. `overlay`:
   *  whether Steam's overlay is open; closed when omitted. */
  steamFile(state: SteamState, overlay?: boolean): string;
  /** Rewrite a control file in place: the running app sees the new state at its next call, and is
   *  told of a change of the overlay. */
  setSteam(file: string, state: SteamState, overlay?: boolean): void;
  /** The official database's `player` identities, lowercase hex without a `0x`. */
  players(label: string): string[];
  /** How many AuthenticateUserTicket requests the Steam fake has received. */
  authentications(): Promise<number>;
  /** How many `POST /ticket` requests the account service has received. */
  ticketRequests(): Promise<number>;
  /** Present `ticket` at the service's `POST /world/check` as a world answering to `names`
   *  would. The name the ticket was issued for, or `undefined` when the service refuses it.
   *  Either way the ticket is spent. An error names the status and never the ticket. */
  redeem(ticket: string, names: readonly string[]): Promise<string | undefined>;
  stop(): Promise<void>;
}

/** What a control file of the stand-in Steam client (./steamFake.cjs) says. */
export interface SteamControl {
  readonly running: boolean;
  readonly overlay: boolean;
  /** Where a ticket is fetched; without it the client gives none. */
  readonly tickets?: string;
  /** Whether Steam has an on-screen keyboard to show; none when omitted. One that is shown closes
   *  once this is no longer true. `'undrawn'`: Steam accepts a call for it, never answers, and
   *  draws nothing. */
  readonly keyboard?: boolean | 'undrawn';
}

/** Write the control file `file`, renamed into place: the app never reads half a file. */
export function writeSteamControl(file: string, control: SteamControl): void {
  const next = `${file}.next`;
  writeFileSync(next, JSON.stringify(control));
  renameSync(next, file);
}

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const ACCOUNT_DIR = join(REPO, 'account-service');
const ISSUER_SCRIPT = fileURLToPath(new URL('./steamIssuer.mjs', import.meta.url));
/** The module's build directory, shared with the client e2e's sign-in rig: one build serves both. */
const MODULE_TARGET_DIR = join(REPO, 'target', 'signin-gate');
const MODULE_WASM = join(
  MODULE_TARGET_DIR,
  'wasm32-unknown-unknown',
  'release',
  'monster_realm_module.wasm',
);
/** The client id the e2e build signs in with; the token's audience is the one the module allows. */
const CLIENT_ID = 'monster-realm';
/** The database identity `redeem` gives as the asking world's: any one will do, since a ticket is
 *  bound to a name and not to an identity. */
const REDEEMING_WORLD = 'c0'.repeat(32);

function setting(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (value === '') {
    throw new Error(`${name} is not set: run this spec through \`just desktop-e2e electron\``);
  }
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run a command to its end and answer its stdout; a failure names the step. */
function run(
  label: string,
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs: number },
): string {
  try {
    return execFileSync(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      encoding: 'utf8',
      timeout: options.timeoutMs,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    const output = `${failed.stdout ?? ''}\n${failed.stderr ?? ''}`.trim().slice(-4000);
    throw new Error(
      `${label}: \`${command} ${args.join(' ')}\` failed: ${messageOf(error)}\n${output}`,
    );
  }
}

/** Refuse to start beside whatever holds `port`: the rig's addresses are fixed. */
function refuseTakenPort(host: string, port: number, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', () => {
      reject(
        new Error(
          `port ${port} is taken, and the Steam sign-in spec needs it for ${what}: stop what listens there`,
        ),
      );
    });
    probe.listen(port, host, () => probe.close(() => resolve()));
  });
}

async function answers(
  url: string,
  timeoutMs: number,
  ended: () => string | undefined,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const gone = ended();
    if (gone !== undefined) throw new Error(`nothing will answer at ${url}: ${gone}`);
    try {
      await fetch(url);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`nothing answered at ${url} in ${timeoutMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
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

/** The account service's environment: the inherited one without any setting of the service's,
 *  then the profile and the data directory. */
function serviceEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const upper = name.trim().toUpperCase();
    if (upper.startsWith('MR_ACCOUNT_') || upper.startsWith('MR_STEAM_')) continue;
    env[name] = value;
  }
  env.MR_ACCOUNT_PROFILE = 'local-dev';
  env.MR_ACCOUNT_DATA_DIR = dataDir;
  return env;
}

interface IssuerReady {
  readonly issuer: string;
  readonly control: string;
  readonly owner: string;
  readonly stranger: string;
}

/** Start ./steamIssuer.mjs and wait for the line that says where it listens. */
function startIssuer(dataDir: string): {
  readonly proc: ChildProcess;
  readonly ready: Promise<IssuerReady>;
} {
  const proc = spawn(process.execPath, [ISSUER_SCRIPT], {
    cwd: ACCOUNT_DIR,
    env: serviceEnv(dataDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  const ready = new Promise<IssuerReady>((resolve, reject) => {
    const limit = setTimeout(
      () => reject(new Error(`the account service did not start in 60 s\n${err.slice(-4000)}`)),
      60_000,
    );
    const fail = (why: string): void => {
      clearTimeout(limit);
      reject(new Error(`the account service ${why}\n${err.slice(-4000)}`));
    };
    proc.once('error', (error) => fail(`could not start: ${error.message}`));
    proc.once('exit', (code, signal) => fail(`ended at its start (${code ?? signal})`));
    proc.stderr?.on('data', (chunk: Buffer) => {
      err = (err + chunk.toString('utf8')).slice(-16_384);
    });
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const line = out.split('\n').find((l) => l.trim().startsWith('{'));
      if (line === undefined || !out.includes('\n')) return;
      clearTimeout(limit);
      try {
        resolve(JSON.parse(line) as IssuerReady);
      } catch (error) {
        reject(new Error(`the account service printed no JSON line: ${messageOf(error)}`));
      }
    });
  });
  return { proc, ready };
}

function stopChild(proc: ChildProcess | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (proc === undefined || proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    const force = setTimeout(() => proc.kill('SIGKILL'), 5_000);
    proc.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

/** An identity as lowercase hex without a `0x`. */
function bareHex(identity: string): string {
  const lower = identity.trim().toLowerCase();
  return lower.startsWith('0x') ? lower.slice(2) : lower;
}

/**
 * Start the official server, the account service and its Steam fake. Slow at its first run (it
 * builds the module): call it in a `beforeAll` with `test.setTimeout(900_000)`, and `stop()` in
 * `afterAll`. A failure stops whatever it had started.
 */
export async function startSteamRig(): Promise<SteamRig> {
  const uri = setting('MR_E2E_OFFICIAL_URI');
  const db = setting('MR_E2E_OFFICIAL_DB');
  const issuer = setting('MR_E2E_OFFICIAL_ISSUER');
  const { hostname, port } = new URL(uri);
  const issuerAt = new URL(issuer);
  const server = `http://${hostname}:${port}`;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(db)) throw new Error('MR_E2E_OFFICIAL_DB is malformed');
  await refuseTakenPort(hostname, Number(port), 'the official server of its build');
  await refuseTakenPort(issuerAt.hostname, Number(issuerAt.port), 'the account service');

  const root = mkdtempSync(join(tmpdir(), 'mr-desktop-steam-rig-'));
  let host: ChildProcess | undefined;
  let service: ChildProcess | undefined;
  const stopAll = (): void => {
    service?.kill('SIGKILL');
    host?.kill('SIGKILL');
  };
  process.once('exit', stopAll);
  const stop = async (): Promise<void> => {
    process.off('exit', stopAll);
    await Promise.all([stopChild(service), stopChild(host)]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  try {
    run(
      'module build',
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
        '--target-dir',
        MODULE_TARGET_DIR,
      ],
      { cwd: REPO, timeoutMs: 840_000 },
    );
    if (!existsSync(MODULE_WASM)) throw new Error(`module build: ${MODULE_WASM} is missing`);

    const logFile = join(root, 'host.log');
    const log = openSync(logFile, 'a');
    const started = spawn(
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
        `${hostname}:${port}`,
      ],
      { stdio: ['ignore', log, log] },
    );
    closeSync(log);
    host = started;
    let hostEnded: string | undefined;
    started.once('error', (error) => {
      hostEnded = `the host could not start: ${error.message}`;
    });
    started.once('exit', (code, signal) => {
      // Its log goes with the rig's directory, so what it last said is kept here.
      hostEnded = `the host ended (${code ?? signal})\n${readFileSync(logFile, 'utf8').slice(-4000)}`;
    });
    await answers(`${server}/`, 60_000, () => hostEnded);
    // Published as the identity this host issued, kept in a CLI config of its own.
    const home = run(
      'host login',
      'node',
      [join(REPO, 'scripts', 'local-host-login.mjs'), server],
      {
        cwd: REPO,
        timeoutMs: 60_000,
      },
    ).trim();
    if (home === '') throw new Error(`the login to ${server} printed no config home`);
    const asOwner = { ...process.env, XDG_CONFIG_HOME: home };
    run(
      'module publish',
      'spacetime',
      ['publish', '-s', server, '--bin-path', MODULE_WASM, '--delete-data', '-y', db],
      { cwd: REPO, env: asOwner, timeoutMs: 180_000 },
    );

    run('account install', 'just', ['account-install'], { cwd: REPO, timeoutMs: 300_000 });
    const dataDir = join(root, 'account');
    const issuing = startIssuer(dataDir);
    service = issuing.proc;
    const ready = await issuing.ready;
    if (ready.issuer !== issuer) {
      throw new Error(
        `the account service is ${ready.issuer}, and the build signs in at ${issuer}`,
      );
    }
    const admin = (label: string, args: readonly string[]): string =>
      run(label, process.execPath, ['src/admin/cli.ts', ...args], {
        cwd: ACCOUNT_DIR,
        env: serviceEnv(dataDir),
        timeoutMs: 60_000,
      });
    // The grant takes any registered client; the address is the dev client's, and never visited.
    admin('set-client', ['set-client', CLIENT_ID, 'http://localhost:5290/']);
    const entitled = admin('set-entitlement', [
      'set-entitlement',
      `steam:${ready.owner}`,
      'entitled',
    ]);
    if (!entitled.includes('entitled=true')) {
      throw new Error(`set-entitlement: the owner is not entitled\n${entitled.slice(-2000)}`);
    }

    const players = (label: string): string[] =>
      sqlRows(
        run(label, 'spacetime', ['sql', '-s', server, db, 'SELECT * FROM player'], {
          cwd: REPO,
          env: asOwner,
          timeoutMs: 15_000,
        }),
        label,
      ).map((row) => bareHex(row.identity ?? ''));
    let files = 0;
    const setSteam = (file: string, state: SteamState, overlay = false): void =>
      writeSteamControl(
        file,
        state === 'not-running'
          ? { running: false, overlay }
          : { running: true, overlay, tickets: `${ready.control}/ticket/${state}` },
      );
    const counted = async (path: string, what: string): Promise<number> => {
      const answer = await fetch(`${ready.control}${path}`);
      const count = Number(await answer.text());
      if (answer.status !== 200 || !Number.isInteger(count)) {
        throw new Error(`the rig did not say ${what} (${answer.status})`);
      }
      return count;
    };
    return {
      uri,
      db,
      ticketRequests: () => counted('/ticket-requests', 'how many tickets were asked for'),
      redeem: async (ticket, names) => {
        const answer = await fetch(`${issuer}/world/check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket, names, world: REDEEMING_WORLD }),
        });
        if (answer.status === 403) {
          await answer.body?.cancel();
          return undefined;
        }
        const body: unknown = answer.status === 200 ? await answer.json() : undefined;
        const name =
          typeof body === 'object' && body !== null && Object.hasOwn(body, 'name')
            ? (body as { name: unknown }).name
            : undefined;
        if (typeof name !== 'string') {
          throw new Error(`the world check gave no name for the ticket (${answer.status})`);
        }
        return name;
      },
      steamFile: (state, overlay) => {
        files += 1;
        const file = join(root, `steam-${files}.json`);
        setSteam(file, state, overlay);
        return file;
      },
      setSteam,
      players,
      authentications: () => counted('/authentications', 'how often Steam was asked'),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
