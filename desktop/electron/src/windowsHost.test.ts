// The app's own world host on Windows, with nothing faked: the real `spacetimedb-standalone.exe`,
// the real module builds and the real process query. Every test has a directory of its own, and
// cleanup ends only what that test started or what its own world's files name.
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
  spawnSync,
} from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import * as http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type HostDeps,
  type HostRecord,
  identifyProcess,
  nodeHostDeps,
  type OpeningWorld,
  openWorld,
  type ProcessIdentity,
  parseHostRecord,
} from './host';
import type { Endpoint } from './hostGate';
import { nodeConnect, openOwnerSession } from './publish';
import {
  createWorldDirectory,
  embeddedModule,
  nodeCreateDeps,
  nodeTokenDeps,
  nodeWorldFiles,
  type PrepareDeps,
  type WorldPaths,
  withOwner,
  worldSteps,
  writeOwnerToken,
} from './worlds';

const SRC = dirname(fileURLToPath(import.meta.url));
const MODULES = join(SRC, '..', '..', '..', 'target', 'desktop-modules');
const HOST_BINARY = resolve(
  process.env.MR_TOOLS_DIR ?? join(homedir(), '.local', 'mr-tools'),
  'spacetime',
  'spacetimedb-standalone.exe',
);
const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const ORIGIN = 'mr://app';

/** The two builds of the module: `dev_reducers` has `DEV_REDUCER` and the other has not. */
type Build = 'dev_reducers' | 'open_join';
const SHARED_REDUCER = 'set_world_access';
const DEV_REDUCER = 'grant_bait';

/** Identities as a host makes them: they begin with `c200`. */
const FIRST_FRIEND = `c200${'1a'.repeat(30)}`;
const SECOND_FRIEND = `c200${'2b'.repeat(30)}`;

/** How long a test that opens worlds may take on a loaded runner. */
const TEST_MS = 480_000;
const HOOK_MS = 240_000;
/** How long a child may take to start, answer or end. */
const CHILD_MS = 90_000;
const REQUEST_MS = 60_000;
const COMMAND_MS = 60_000;
const POLL_MS = 100;
/** When a child this suite started ends by itself, should the suite die before it. */
const SELF_EXIT_MS = TEST_MS + HOOK_MS;
/** How many queries about a process that is there may fail before the failure is told. */
const IDENTIFY_TRIES = 6;

interface Child {
  readonly process: ChildProcessWithoutNullStreams;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly hasExited: () => boolean;
}

interface TestWorld {
  readonly paths: WorldPaths;
  readonly id: string;
  readonly dir: string;
  readonly data: string;
  readonly backup: string;
}

interface OpenedWorld {
  /** Where its host listens. */
  readonly host: Endpoint;
  readonly close: () => Promise<void>;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

/** Poll `read` until it gives a value; `what` says what was waited for. */
async function until<T>(what: () => string, read: () => T | undefined): Promise<T> {
  const end = Date.now() + CHILD_MS;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`not within ${CHILD_MS} ms: ${what()}`);
    await sleep(POLL_MS);
  }
}

/** Whether a process holds `pid`. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // One that may not be signalled is there all the same.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The identity of `pid`, or `undefined` when there is no such process. A query that fails is asked
 *  again, as a cold one may time out; rejects as the last one did when every one failed. */
async function identified(pid: number): Promise<ProcessIdentity | undefined> {
  let failure: unknown;
  for (let tries = 0; tries < IDENTIFY_TRIES; tries++) {
    if (!isAlive(pid)) return undefined;
    try {
      return await identifyProcess(pid);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Every entry under `dir` by its relative path: a file as its size and SHA-256. */
function snapshot(dir: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        entries[relative(dir, path)] = 'directory';
        walk(path);
      } else {
        const bytes = readFileSync(path);
        entries[relative(dir, path)] = `${bytes.length} ${sha256Of(bytes)}`;
      }
    }
  };
  walk(dir);
  return entries;
}

function ask(
  host: Endpoint,
  method: 'GET' | 'POST',
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body = '',
): Promise<{ status: number; body: string }> {
  return new Promise((done, reject) => {
    const asked = http.request(
      { host: host.address, port: host.port, method, path, headers: { ...headers }, agent: false },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.on('error', reject);
        response.on('end', () => done({ status: response.statusCode ?? 0, body: text }));
      },
    );
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`${method} ${path}: no answer within ${REQUEST_MS} ms`));
    });
    asked.end(body);
  });
}

/** The names of the reducers of the module the open world runs. */
async function reducersOf({ id }: TestWorld, host: Endpoint): Promise<string[]> {
  const path = `/v1/database/world-${id}/schema?version=9`;
  const answer = await ask(host, 'GET', path);
  expect(answer.status, `${path}: ${answer.body.slice(0, 300)}`).toBe(200);
  const { reducers } = JSON.parse(answer.body) as { reducers: { name: string }[] };
  return reducers.map(({ name }) => name);
}

/** The world's admission rows, answered once they are durable. */
async function durableAdmissions({ id, dir }: TestWorld, host: Endpoint): Promise<unknown[][]> {
  const token = readFileSync(join(dir, 'owner-token'), 'utf8').trim();
  const answer = await ask(
    host,
    'POST',
    `/v1/database/world-${id}/sql?confirmed=true`,
    { Authorization: `Bearer ${token}` },
    'SELECT * FROM world_admission',
  );
  if (answer.status !== 200) {
    throw new Error(`the admissions: HTTP ${answer.status} ${answer.body.slice(0, 300)}`);
  }
  const [result] = JSON.parse(answer.body) as { rows: unknown[][] }[];
  if (result === undefined) throw new Error('the admissions: the host gave no result');
  return result.rows;
}

function readRecord({ dir }: TestWorld): HostRecord {
  const path = join(dir, 'host.json');
  if (!existsSync(path)) throw new Error(`${path} is missing: the host was not recorded`);
  const text = readFileSync(path, 'utf8');
  const record = parseHostRecord(text);
  if (record === undefined) throw new Error(`${path} is no record of a host: ${text}`);
  return record;
}

const readState = ({ dir }: TestWorld): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Record<string, unknown>;

/** The access list of `file`, read by Windows PowerShell, and this user's SID. */
function accessListOf(file: string): { user: string; protected: string; rules: string[] } {
  const script = `
$ErrorActionPreference = 'Stop'
$acl = Get-Acl -LiteralPath $env:MR_ACL_FILE
[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
[string]$acl.AreAccessRulesProtected
foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
  @($rule.IdentityReference.Value, [string]$rule.AccessControlType, [string]$rule.FileSystemRights, [string]$rule.IsInherited) -join '|'
}`;
  // Modules of a PowerShell 7 that started this process do not load in Windows PowerShell.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'),
  );
  const stdout = execFileSync(
    join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      timeout: COMMAND_MS,
      windowsHide: true,
      env: { ...env, MR_ACL_FILE: file },
    },
  );
  const [user = '', isProtected = '', ...rules] = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return { user, protected: isProtected, rules };
}

/** A shell that opens the world it is given and holds it open. It prints where the host listens
 *  once the world has opened. */
const SHELL = `
import { nodeHostDeps, openWorld } from './host';
const [dir, binary, form] = process.argv.slice(2);
const real = nodeHostDeps({ detached: form === 'detached' });
let address = '';
const deps = {
  ...real,
  spawn: (file, args) => {
    address = args[args.indexOf('--listen-addr') + 1];
    return real.spawn(file, args);
  },
};
const opening = openWorld(dir, binary, ${JSON.stringify(ORIGIN)}, deps);
setTimeout(() => void opening.close().then(() => process.exit(3)), ${SELF_EXIT_MS});
opening.opened.then(
  () => process.stdout.write('opened ' + address + '\\n'),
  (error) => process.stderr.write('refused: ' + error.message + '\\n', () => process.exit(1)),
);
`;

/** A program that writes back what it reads, and ends with its stdin. */
const IDLER = `
setTimeout(() => process.exit(3), ${SELF_EXIT_MS});
process.stdin.on('data', (chunk) => process.stdout.write(chunk));
process.stdin.on('end', () => process.exit(0));
`;

describe.skipIf(process.platform !== 'win32')('a world host on Windows', () => {
  const startedIn = process.cwd();
  let suiteRoot = '';
  let root = '';
  let bundled: string | undefined;
  const openings: OpeningWorld[] = [];
  const children: Child[] = [];
  const worlds: TestWorld[] = [];

  /** The bundle of `SHELL`, made once. */
  function shellBundle(): string {
    if (bundled !== undefined) return bundled;
    const outfile = join(suiteRoot, 'shell.cjs');
    buildSync({
      stdin: { contents: SHELL, resolveDir: SRC, sourcefile: 'shell-entry.js', loader: 'js' },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      logLevel: 'silent',
      outfile,
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(join(SRC, 'core.ts')).href) },
    });
    bundled = outfile;
    return outfile;
  }

  function startNode(args: readonly string[]): Child {
    const child = spawn(process.execPath, [...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let ended = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    // A write to a child that has ended fails here; the wait for its answer tells of it.
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => {
      stderr += `${error.message}\n`;
      if (child.pid === undefined) ended = true;
    });
    child.on('exit', () => {
      ended = true;
    });
    const started: Child = {
      process: child,
      stdout: () => stdout,
      stderr: () => stderr,
      hasExited: () => ended,
    };
    children.push(started);
    return started;
  }

  /** What `pattern` finds in what the child has written to stdout. */
  async function says(child: Child, pattern: RegExp, what: string): Promise<RegExpExecArray> {
    const told = (): string => `${what}; its stderr: ${child.stderr() || '(empty)'}`;
    const answer = await until<RegExpExecArray | 'exited'>(told, () => {
      const found = pattern.exec(child.stdout());
      return found ?? (child.hasExited() ? 'exited' : undefined);
    });
    if (answer !== 'exited') return answer;
    // The last of its stderr may arrive after the exit.
    await sleep(500);
    throw new Error(`the child ended (${child.process.exitCode}) before this: ${told()}`);
  }

  async function terminate(child: Child): Promise<void> {
    if (!child.hasExited()) child.process.kill('SIGKILL');
    await until(
      () => `the child ${child.process.pid} ends`,
      () => child.hasExited() || undefined,
    );
  }

  /** A directory as a built app has it for its module, holding `build`; and that module's hash. */
  function moduleOf(build: Build): { dir: string; sha256: string } {
    const wasm = join(MODULES, `${build}.wasm`);
    if (!existsSync(wasm))
      throw new Error(`${wasm} is missing: \`just desktop-modules\` builds it`);
    const dir = join(root, 'modules', build);
    const bytes = readFileSync(wasm);
    const sha256 = sha256Of(bytes);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'module.wasm'), bytes);
    writeFileSync(
      join(dir, 'module.json'),
      JSON.stringify({ sha256, profile: 'test', ordinal: 1 }),
    );
    return { dir, sha256 };
  }

  const prepareDeps = (build: Build): PrepareDeps => {
    const { dir } = moduleOf(build);
    return {
      files: nodeWorldFiles(),
      tokens: nodeTokenDeps(),
      module: () => embeddedModule(dir),
      nowMs: () => Date.now(),
      session: (host, publicKeyPem) =>
        openOwnerSession(nodeConnect(), host, publicKeyPem, () => Date.now()),
    };
  };

  /** Open the world as an app that embeds `build` does. */
  async function open(
    world: TestWorld,
    build: Build,
    deps: HostDeps = nodeHostDeps(),
  ): Promise<OpenedWorld> {
    if (!existsSync(HOST_BINARY)) {
      throw new Error(`${HOST_BINARY} is missing: unpack the Windows SpacetimeDB archive there`);
    }
    const steps = worldSteps(world.paths, world.id, prepareDeps(build));
    let host: Endpoint | undefined;
    const opening = openWorld(world.dir, HOST_BINARY, ORIGIN, deps, {
      ...steps,
      withHost: async (at) => {
        host = at;
        await steps.withHost?.(at);
      },
    });
    openings.push(opening);
    await opening.opened;
    if (host === undefined) throw new Error('the world opened and its step was given no host');
    return { host, close: () => opening.close() };
  }

  /** Admit `friend` as the world's owner and return the admissions once they are durable. */
  async function admit(world: TestWorld, host: Endpoint, friend: string): Promise<unknown[][]> {
    await withOwner(world.paths, world.id, host, prepareDeps('open_join'), (session, db, token) =>
      session.setAccess(db, token, 'open', [friend]),
    );
    const rows = await durableAdmissions(world, host);
    expect(JSON.stringify(rows), 'PRECONDITION: the admission is durable').toContain(friend);
    return rows;
  }

  /** Create a world with `build`; it is open, with one durable admission. */
  async function create(
    build: Build,
  ): Promise<{ world: TestWorld; opened: OpenedWorld; admissions: unknown[][] }> {
    const paths = { worlds: join(root, 'worlds'), backups: join(root, 'world-backups') };
    const id = await createWorldDirectory(paths, 'Fern Hollow', nodeCreateDeps());
    const dir = join(paths.worlds, id);
    const world = { paths, id, dir, data: join(dir, 'data'), backup: join(paths.backups, id) };
    worlds.push(world);
    const opened = await open(world, build);
    return { world, opened, admissions: await admit(world, opened.host, FIRST_FRIEND) };
  }

  /** Create a world and close it. */
  async function createClosed(): Promise<TestWorld> {
    const { world, opened } = await create('open_join');
    await opened.close();
    return world;
  }

  /** Open the closed world in a shell of its own, with a host started in `form`. */
  async function openInShell(
    world: TestWorld,
    form: 'detached' | 'attached',
  ): Promise<{ shell: Child; host: Endpoint }> {
    const shell = startNode([shellBundle(), world.dir, HOST_BINARY, form]);
    const [, address = '', port = ''] = await says(
      shell,
      /^opened ([\d.]+):(\d+)$/m,
      'the shell opens the world',
    );
    return { shell, host: { address, port: Number(port) } };
  }

  /** Have the idler write back `word`. */
  async function exchange(idler: Child, word: string): Promise<void> {
    idler.process.stdin.write(`${word}\n`);
    await says(idler, new RegExp(`^${word}$`, 'm'), `the idler writes back ${word}`);
  }

  /** End the hosts this test's worlds left: those their files name, and only while the process is
   *  this suite's host binary. One that cannot be identified is not signalled; it is told of once
   *  the others have ended. */
  async function stopLeftHosts(): Promise<void> {
    const failures: unknown[] = [];
    for (const { dir, data } of worlds.splice(0)) {
      const textOf = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');
      const pids = new Set([
        parseHostRecord(textOf(join(dir, 'host.json')))?.pid,
        Number(textOf(join(data, 'spacetime.pid')).trim()),
      ]);
      for (const pid of pids) {
        if (pid === undefined || !Number.isInteger(pid) || pid < 1) continue;
        try {
          const executable = (await identified(pid))?.executable;
          if (executable === undefined) continue;
          if (resolve(executable).toLowerCase() !== HOST_BINARY.toLowerCase()) continue;
          process.kill(pid, 'SIGKILL');
          await until(
            () => `the left host ${pid} ends`,
            () => (isAlive(pid) ? undefined : true),
          );
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length > 0) {
      throw new Error(`hosts may be left running: ${failures.map(String).join('; ')}`);
    }
  }

  const removeDir = (dir: string): Promise<void> =>
    rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });

  beforeAll(async () => {
    suiteRoot = mkdtempSync(join(tmpdir(), 'mr-windows-host-'));
    // The first query of a machine is the slow one; it runs here, not in a world's opening.
    await identified(process.pid);
  }, HOOK_MS);

  beforeEach(() => {
    root = mkdtempSync(join(suiteRoot, 'test-'));
  });

  afterEach(async () => {
    const failures: unknown[] = [];
    const steps = [
      () => process.chdir(startedIn),
      () => Promise.all(openings.splice(0).map((opening) => opening.close())),
      () => Promise.all(children.splice(0).map(terminate)),
      stopLeftHosts,
      () => removeDir(root),
    ];
    // Each step runs whatever became of the ones before it.
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new Error(`cleanup failed: ${failures.map(String).join('; ')}`);
    }
  }, HOOK_MS);

  afterAll(async () => {
    if (suiteRoot !== '') await removeDir(suiteRoot);
  }, HOOK_MS);

  it(
    '[rb-183.C1.1] stops a host a dead shell left running and opens the world on a new one with its durable data',
    async () => {
      const world = await createClosed();
      const { shell, host } = await openInShell(world, 'detached');
      const admissions = await admit(world, host, SECOND_FRIEND);
      await terminate(shell);
      const left = readRecord(world);
      expect(isAlive(left.pid), 'PRECONDITION: the host outlived its shell').toBe(true);
      const ping = await ask(host, 'GET', '/v1/ping');
      expect(ping.status, 'PRECONDITION: the left host still answers').toBe(200);

      const opened = await open(world, 'open_join');
      expect(isAlive(left.pid), 'the left host is stopped').toBe(false);
      const { pid } = readRecord(world);
      expect(pid, 'the record names another host').not.toBe(left.pid);
      expect(isAlive(pid), 'the new host runs').toBe(true);
      expect(await durableAdmissions(world, opened.host), 'the admissions').toEqual(admissions);
    },
    TEST_MS,
  );

  it(
    '[rb-183.C1.1] opens a world again after its host ended with the shell that died, with its durable data',
    async () => {
      const world = await createClosed();
      const { shell, host } = await openInShell(world, 'attached');
      const admissions = await admit(world, host, SECOND_FRIEND);
      const left = readRecord(world);
      expect(isAlive(left.pid), 'PRECONDITION: the host runs').toBe(true);
      await terminate(shell);
      await until(
        () => `the host ${left.pid} ends with its shell`,
        () => (isAlive(left.pid) ? undefined : true),
      );
      expect(readRecord(world), 'the dead shell left its record').toEqual(left);

      const opened = await open(world, 'open_join');
      const { pid } = readRecord(world);
      expect(isAlive(pid), 'the recorded host runs').toBe(true);
      expect(await durableAdmissions(world, opened.host), 'the admissions').toEqual(admissions);
    },
    TEST_MS,
  );

  it(
    '[rb-183.C1.1] leaves a live process running when the record gives it another start time',
    async () => {
      const world = await createClosed();
      const idler = startNode(['-e', IDLER]);
      await exchange(idler, 'before');
      const pid = idler.process.pid ?? 0;
      const identity = await identified(pid);
      if (identity === undefined) throw new Error(`the idler ${pid} could not be identified`);
      const startedAt = String(BigInt(identity.startedAt) + 10_000_000n);
      writeFileSync(join(world.dir, 'host.json'), JSON.stringify({ pid, ...identity, startedAt }));
      expect(readRecord(world), 'PRECONDITION: only the start time differs').toEqual({
        pid,
        executable: identity.executable,
        startedAt,
      });

      const real = nodeHostDeps();
      const answers: (ProcessIdentity | undefined)[] = [];
      await open(world, 'open_join', {
        ...real,
        identify: async (asked) => {
          const answer = await real.identify(asked);
          if (asked === pid) answers.push(answer);
          return answer;
        },
      });
      expect(answers[0], 'the opening was told who holds the recorded pid').toEqual(identity);
      expect(readRecord(world).pid, 'the record names the new host').not.toBe(pid);
      await exchange(idler, 'after');
    },
    TEST_MS,
  );

  it(
    '[rb-183.C1.2] upgrades a world made with another build, keeping a copy and its data',
    async () => {
      const dev = moduleOf('dev_reducers');
      const own = moduleOf('open_join');
      expect(dev.sha256, 'PRECONDITION: the builds differ').not.toBe(own.sha256);
      const { world, opened: made, admissions } = await create('dev_reducers');
      expect(await reducersOf(world, made.host), 'the world runs the first build').toEqual(
        expect.arrayContaining([SHARED_REDUCER, DEV_REDUCER]),
      );
      await made.close();
      expect(readState(world).module, 'the first build is recorded').toBe(dev.sha256);
      expect(existsSync(world.backup), 'no copy before the upgrade').toBe(false);
      const dataBefore = snapshot(world.data);

      const opened = await open(world, 'open_join');
      expect(snapshot(world.backup), 'the copy is the data as it was').toEqual(dataBefore);
      const state = readState(world);
      expect(state.module, 'the second build is recorded').toBe(own.sha256);
      expect(state, 'the upgrade is finished').not.toHaveProperty('upgrading');
      const reducers = await reducersOf(world, opened.host);
      expect(reducers, 'the world runs a module').toContain(SHARED_REDUCER);
      expect(reducers, 'and it is the second build').not.toContain(DEV_REDUCER);
      expect(await durableAdmissions(world, opened.host), 'the admissions').toEqual(admissions);
    },
    TEST_MS,
  );

  it(
    "[rb-183.C1.2] leaves a created world's owner token readable by this user alone",
    async () => {
      const { world } = await create('open_join');
      const { user, ...list } = accessListOf(join(world.dir, 'owner-token'));
      expect(user, 'PRECONDITION: the user has a SID').toMatch(/^S-1-\d+(-\d+)+$/);
      expect(list).toEqual({
        protected: 'True',
        rules: [`${user}|Allow|FullControl|False`],
      });
    },
    TEST_MS,
  );

  it(
    '[rb-183.C1.2] keeps an owner token for this user alone in a folder that hands down no access',
    () => {
      const dir = join(root, 'hands-down-nothing');
      mkdirSync(dir);
      const { user } = accessListOf(dir);
      expect(user, 'PRECONDITION: the user has a SID').toMatch(/^S-1-\d+(-\d+)+$/);
      execFileSync(
        join(SYSTEM32, 'icacls.exe'),
        [dir, '/inheritance:r', '/grant:r', `*${user}:F`],
        { encoding: 'utf8', timeout: COMMAND_MS, windowsHide: true },
      );
      // With nothing to inherit, a new file takes the access list of the process that makes it.
      const plain = join(dir, 'plain');
      writeFileSync(plain, '');
      const others = accessListOf(plain).rules.filter((rule) => !rule.startsWith(`${user}|`));
      expect(others, 'PRECONDITION: a plain file here is open to others').not.toEqual([]);

      const text = 'the text of a token';
      writeOwnerToken(dir, text, nodeTokenDeps());
      const file = join(dir, 'owner-token');
      expect(accessListOf(file)).toEqual({
        user,
        protected: 'True',
        rules: [`${user}|Allow|FullControl|False`],
      });
      expect(readFileSync(file, 'utf8'), 'the token reads back').toBe(text);
    },
    TEST_MS,
  );

  it(
    '[rb-183.C1.1] identifies a process whatever powershell.exe is in the current directory',
    async () => {
      const before = await identified(process.pid);
      expect(before, 'PRECONDITION: this process can be identified').toBeDefined();
      const planted = join(root, 'planted');
      mkdirSync(planted);
      copyFileSync(join(SYSTEM32, 'whoami.exe'), join(planted, 'powershell.exe'));
      process.chdir(planted);
      // Windows PowerShell would print the word.
      const bare = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "'genuine'"],
        { encoding: 'utf8', timeout: COMMAND_MS, windowsHide: true },
      );
      expect(bare.error, 'PRECONDITION: a program of that name starts').toBeUndefined();
      expect(bare.stdout, 'PRECONDITION: the bare name is the planted one').not.toContain(
        'genuine',
      );

      expect(await identified(process.pid)).toEqual(before);
    },
    TEST_MS,
  );
});
