// The bundled host of a world this shell opens: a `spacetimedb-standalone` child process that
// keeps its data and keys in the world's directory and listens where only this shell knows, behind
// the host gate on the world's own port. A page is given the world only after the child answered
// with the world's key and a ping came back through the gate; the host is stopped with the world.
//
// docs/DECISIONS.md "The host gate is the only door to a bundled host".
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile, readlink } from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB_NAME, type Endpoint, type Gate, type GateOptions, startGate } from './hostGate';

export interface World {
  readonly db: string;
  /** The world's fixed loopback port: the one its page dials, where the gate listens. */
  readonly port: number;
}

/** The JSON object `text` holds when its keys are exactly `keys`, else `undefined`. */
function objectWith(text: string, keys: readonly string[]): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) return undefined;
  return value as Record<string, unknown>;
}

/** The world `world.json`'s text describes; throws an `Error` saying what is wrong. The text
 *  must be a JSON object with exactly the keys `db` (a string matching `^[A-Za-z0-9_-]{1,64}$`)
 *  and `port` (an integer from 1024 to 65535). */
export function parseWorld(text: string): World {
  const value = objectWith(text, ['db', 'port']);
  if (value === undefined) throw new Error('it is not a JSON object of exactly db and port');
  const { db, port } = value;
  if (typeof db !== 'string' || !DB_NAME.test(db)) throw new Error('its db is not a world name');
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error('its port is not a whole number from 1024 to 65535');
  }
  return { db, port };
}

/** `ws://127.0.0.1:<port>`: the address the page dials, which is the gate. */
export function worldUri(world: World): string {
  return `ws://127.0.0.1:${world.port}`;
}

/** The shell document of a world this shell hosts, as JSON text. */
export function localDocument(world: World): string {
  return JSON.stringify({
    connection: { uri: worldUri(world), db: world.db, kind: 'local' },
    host: 'desktop',
  });
}

export interface ProcessIdentity {
  readonly executable: string;
  readonly startedAt: string;
}

/** What `host.json` holds: the host this shell started for the world, so a later start can tell
 *  that process from any other that came to hold its pid. */
export interface HostRecord extends ProcessIdentity {
  readonly pid: number;
}

/** The record `host.json`'s text holds, or `undefined` for anything but a JSON object with
 *  exactly a positive integer `pid` and non-empty strings `executable` and `startedAt`. */
export function parseHostRecord(text: string): HostRecord | undefined {
  const value = objectWith(text, ['pid', 'executable', 'startedAt']);
  if (value === undefined) return undefined;
  const { pid, executable, startedAt } = value;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return undefined;
  if (typeof executable !== 'string' || executable === '') return undefined;
  if (typeof startedAt !== 'string' || startedAt === '') return undefined;
  return { pid, executable, startedAt };
}

/** The host's arguments: its data and keys in the world's directory, its address `host`. */
export function hostArguments(dir: string, host: Endpoint): string[] {
  return [
    'start',
    '--data-dir',
    join(dir, 'data'),
    '--jwt-key-dir',
    join(dir, 'keys'),
    '--listen-addr',
    `${host.address}:${host.port}`,
    '--non-interactive',
  ];
}

const MODULE_HTTP = '[module-http]\nenabled = true\n';
const MODULE_HTTP_HEADER = /^\s*\[\s*module-http\s*\]\s*(?:#.*)?\r?$/;
const TABLE_HEADER = /^\s*\[\[?[^\]]*\]\]?\s*(?:#.*)?\r?$/;
const ENABLED = /^\s*enabled\s*=/;

/** `config.toml` with module HTTP on. With no file yet, the `[module-http]` table alone.
 *  Otherwise `existing` with exactly one uncommented `enabled` line in that table, reading
 *  `enabled = true` (a file without the table gets it appended); every other line stays as it is
 *  and where it is, so the host's own settings, its log settings among them, are kept. */
export function hostConfig(existing: string | undefined): string {
  if (existing === undefined) return MODULE_HTTP;
  const lines = existing.split('\n');
  const header = lines.findIndex((line) => MODULE_HTTP_HEADER.test(line));
  if (header < 0) return `${existing}\n${MODULE_HTTP}`;
  const next = lines.findIndex((line, i) => i > header && TABLE_HEADER.test(line));
  const end = next < 0 ? lines.length : next;
  const table = lines.slice(header + 1, end);
  const first = table.findIndex((line) => ENABLED.test(line));
  const on = (line: string): string =>
    line.endsWith('\r') ? 'enabled = true\r' : 'enabled = true';
  const written =
    first < 0
      ? [on(lines[header] ?? ''), ...table]
      : table.flatMap((line, i) => (ENABLED.test(line) ? (i === first ? [on(line)] : []) : [line]));
  return [...lines.slice(0, header + 1), ...written, ...lines.slice(end)].join('\n');
}

/** The start time of a Linux process from the text of `/proc/<pid>/stat`: field 22, read after
 *  the last `)` (the command name in field 2 may hold spaces and parentheses); `undefined` when
 *  the text has no such field. */
export function procStartTime(stat: string): string | undefined {
  const name = stat.lastIndexOf(')');
  if (name < 0) return undefined;
  // The text after the name starts at field 3.
  const field = stat
    .slice(name + 1)
    .trim()
    .split(/\s+/)[22 - 3];
  return field !== undefined && /^\d+$/.test(field) ? field : undefined;
}

/** The identity in the two lines the Windows query prints (the executable's path, then its
 *  creation time in ticks); `undefined` unless there are exactly two non-empty lines. */
export function windowsIdentity(stdout: string): ProcessIdentity | undefined {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const [executable, startedAt] = lines;
  if (lines.length !== 2 || executable === undefined || startedAt === undefined) return undefined;
  return { executable, startedAt };
}

/** The identity in the one line macOS `ps -o lstart= -o comm= -p <pid>` prints: five fields of
 *  start time, then the executable (which may hold spaces); `undefined` for anything shorter. */
export function macIdentity(stdout: string): ProcessIdentity | undefined {
  const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S.*)$/.exec(stdout.trim());
  if (match === null) return undefined;
  const [, weekday, month, day, time, year, executable] = match;
  if (executable === undefined) return undefined;
  return { executable, startedAt: [weekday, month, day, time, year].join(' ') };
}

const QUERY_MS = 5_000;

/** What `command` prints, or `undefined` when it fails or takes too long. */
function printed(command: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: QUERY_MS, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
  });
}

async function linuxIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  try {
    const [exe, stat, boot] = await Promise.all([
      readlink(`/proc/${pid}/exe`),
      readFile(`/proc/${pid}/stat`, 'utf8'),
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    ]);
    const started = procStartTime(stat);
    if (started === undefined) return undefined;
    // The kernel marks the link of a binary whose file was replaced, as an update does.
    const executable = exe.endsWith(' (deleted)') ? exe.slice(0, -' (deleted)'.length) : exe;
    // Start times count from the boot, so the boot is part of the time.
    return { executable, startedAt: `${boot.trim()}:${started}` };
  } catch {
    return undefined;
  }
}

/** The executable and start time of the running process `pid`, or `undefined` when there is no
 *  such process or this system cannot say. Together they tell one process from every other that
 *  ever holds the same pid. */
export async function identifyProcess(pid: number): Promise<ProcessIdentity | undefined> {
  if (!Number.isInteger(pid) || pid < 1) return undefined;
  if (process.platform === 'linux') return linuxIdentity(pid);
  if (process.platform === 'win32') {
    const query = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { $p.ExecutablePath; $p.CreationDate.Ticks }`;
    const stdout = await printed('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      query,
    ]);
    return stdout === undefined ? undefined : windowsIdentity(stdout);
  }
  if (process.platform === 'darwin') {
    const stdout = await printed('ps', ['-o', 'lstart=', '-o', 'comm=', '-p', String(pid)]);
    return stdout === undefined ? undefined : macIdentity(stdout);
  }
  return undefined;
}

export interface HostChild {
  readonly pid: number | undefined;
  /** Resolves, once the child has exited or could not be started, with why (for the player:
   *  the exit code or signal and the last of what it wrote to stderr). Never rejects. */
  readonly exited: Promise<string>;
  kill(signal: 'SIGTERM' | 'SIGKILL'): void;
}

export interface HostDeps {
  /** Start `binary` with `args`. A binary that cannot be started gives a child whose `pid` is
   *  `undefined` and whose `exited` resolves. */
  spawn(binary: string, args: readonly string[]): HostChild;
  identify(pid: number): Promise<ProcessIdentity | undefined>;
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  /** A loopback address and port nothing listens on now, for the host. */
  freeEndpoint(): Promise<Endpoint>;
  startGate(options: GateOptions): Promise<Gate>;
  /** `GET http://<address>:<port><path>`; rejects when nothing answers. */
  get(
    endpoint: Endpoint,
    path: string,
  ): Promise<{ readonly status: number; readonly body: string }>;
  sleep(ms: number): Promise<void>;
}

/** A world that was not opened; `message` is what the player is told. */
export class WorldRefusal extends Error {}

export interface OpeningWorld {
  /** Resolves with the world once its page may open; rejects with a `WorldRefusal`. */
  readonly opened: Promise<World>;
  /** Resolves once nothing of this open is left running: after `close()`, after a refusal's
   *  cleanup, or when the host exited by itself after the world opened (the gate is closed
   *  before this resolves). Never rejects. */
  readonly ended: Promise<void>;
  /** Stop the gate and the host this call started and remove its record; during the opening it
   *  ends the opening (`opened` rejects with a `WorldRefusal`). Safe to call more than once;
   *  resolves when `ended` does. */
  close(): Promise<void>;
}

/** How often a stopping process is looked at, and how many looks each signal gets. */
const STOP_POLL_MS = 50;
const STOP_POLLS = 100;
/** How often a starting host is pinged, and how many pings it gets. */
const START_POLL_MS = 10;
const START_POLLS = 1500;

const sameProcess = (a: ProcessIdentity | undefined, b: ProcessIdentity): boolean =>
  a !== undefined && a.executable === b.executable && a.startedAt === b.startedAt;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const textOf = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

/** Open the world in `dir` with the host at `binary`, for a page at `origin`. Returns at once.
 *
 *  The order is the safety of it: the gate takes the world's port before anything else is
 *  touched, so a second shell on the same world stops here and leaves the first one's host and
 *  record alone; a host an earlier shell left running is stopped only when the process holding
 *  the recorded pid has the recorded executable and start time. */
export function openWorld(
  dir: string,
  binary: string,
  origin: string,
  deps: HostDeps,
): OpeningWorld {
  const recordPath = join(dir, 'host.json');
  let gate: Gate | undefined;
  let child: HostChild | undefined;
  /** Why the child exited, once it has. */
  let exit: string | undefined;
  let closeAsked = false;
  let opening = true;
  let stopping: Promise<void> | undefined;

  /** Whether the child exits within `STOP_POLLS` looks. */
  const exitsSoon = async (running: HostChild): Promise<boolean> => {
    for (let poll = 0; poll < STOP_POLLS && exit === undefined; poll++) {
      await Promise.race([running.exited, deps.sleep(STOP_POLL_MS)]);
    }
    return exit !== undefined;
  };

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      await gate?.close();
      if (child === undefined) return;
      if (exit === undefined) {
        child.kill('SIGTERM');
        if (!(await exitsSoon(child))) {
          child.kill('SIGKILL');
          await exitsSoon(child);
        }
      }
      // A child that outlived both signals keeps its record, for the next start to stop it.
      if (exit !== undefined) rmSync(recordPath, { force: true });
    })();
    return stopping;
  };

  let finish: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const end = (): void => {
    void stop().then(finish, finish);
  };

  /** A host that exited while it was starting ends the opening with what it said. */
  const stillRunning = (): void => {
    if (exit !== undefined) throw new WorldRefusal(`the host stopped while starting: ${exit}`);
  };

  /** Between two steps: the place where a `close()` during the opening takes effect. */
  const step = (): void => {
    if (closeAsked) throw new WorldRefusal('the world was closed while it was opening');
  };

  /** Stop the host an earlier shell left running; a process that is not that host is left alone. */
  const stopRecorded = async (): Promise<void> => {
    const text = textOf(recordPath);
    if (text === undefined) return;
    const record = parseHostRecord(text);
    if (record !== undefined && sameProcess(await deps.identify(record.pid), record)) {
      const gone = async (): Promise<boolean> => {
        for (let poll = 0; poll < STOP_POLLS; poll++) {
          step();
          if (!sameProcess(await deps.identify(record.pid), record)) return true;
          await deps.sleep(STOP_POLL_MS);
        }
        return false;
      };
      deps.kill(record.pid, 'SIGTERM');
      if (!(await gone())) {
        deps.kill(record.pid, 'SIGKILL');
        if (!(await gone())) {
          throw new WorldRefusal(
            `an earlier host of this world (process ${record.pid}) is still running and could not be stopped`,
          );
        }
      }
    }
    rmSync(recordPath, { force: true });
  };

  const run = async (): Promise<World> => {
    const worldPath = join(dir, 'world.json');
    const worldText = textOf(worldPath);
    if (worldText === undefined) throw new WorldRefusal(`there is no world file at ${worldPath}`);
    let world: World;
    try {
      world = parseWorld(worldText);
    } catch (error) {
      throw new WorldRefusal(`the world file ${worldPath} cannot be used: ${messageOf(error)}`);
    }

    step();
    const host = await deps.freeEndpoint();
    try {
      gate = await deps.startGate({ port: world.port, origin, db: world.db, host });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        throw new WorldRefusal(
          `port ${world.port} is in use by another program, or this world is already open; close that program and open the world again`,
        );
      }
      throw new WorldRefusal(`port ${world.port} could not be opened: ${messageOf(error)}`);
    }

    step();
    await stopRecorded();

    step();
    const configPath = join(dir, 'data', 'config.toml');
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(configPath, hostConfig(textOf(configPath)));
    const started = deps.spawn(binary, hostArguments(dir, host));
    child = started;
    void started.exited.then((text) => {
      exit = text;
    });

    step();
    if (typeof started.pid === 'number') {
      const identity = await deps.identify(started.pid);
      if (identity !== undefined && exit === undefined) {
        const record: HostRecord = { pid: started.pid, ...identity };
        // Written whole or not at all: a half-written record names no process.
        writeFileSync(`${recordPath}.tmp`, JSON.stringify(record));
        renameSync(`${recordPath}.tmp`, recordPath);
      }
    }

    let answered = false;
    for (let poll = 0; poll < START_POLLS && !answered; poll++) {
      step();
      stillRunning();
      const ping = await deps.get(host, '/v1/ping').catch(() => undefined);
      answered = ping?.status === 200;
      if (!answered) await deps.sleep(START_POLL_MS);
    }
    stillRunning();
    if (!answered) throw new WorldRefusal('the host did not answer in time');

    // Whoever answers at the host's address must hold this world's key and be the child, alive.
    step();
    const key = textOf(join(dir, 'keys', 'id_ecdsa.pub'))?.trim();
    const told = await deps.get(host, '/v1/identity/public-key').catch(() => undefined);
    if (key === undefined || key === '' || told?.status !== 200 || told.body.trim() !== key) {
      throw new WorldRefusal("another program answers at the host's address");
    }
    stillRunning();

    step();
    const through = await deps
      .get({ address: '127.0.0.1', port: world.port }, '/v1/ping')
      .catch(() => undefined);
    if (through?.status !== 200) {
      throw new WorldRefusal('the host did not answer through the gate');
    }
    step();
    return world;
  };

  const opened = run().catch((error: unknown) => {
    throw error instanceof WorldRefusal ? error : new WorldRefusal(messageOf(error));
  });
  opened.then(
    () => {
      opening = false;
      if (closeAsked) end();
      // A host that exits by itself takes its gate with it.
      else void child?.exited.then(end);
    },
    () => {
      opening = false;
      end();
    },
  );

  return {
    opened,
    ended,
    close: () => {
      closeAsked = true;
      if (!opening) end();
      return ended;
    },
  };
}

/** How much of what the host wrote to stderr the player is told. */
const STDERR_TAIL_CHARS = 2_000;

function spawnHost(binary: string, args: readonly string[]): HostChild {
  // stderr goes to a file, not a pipe: a host must not be bound to the life of the shell that
  // reads it (a shell that died leaves a host the next start stops by its record).
  const logDir = mkdtempSync(join(tmpdir(), 'mr-host-'));
  const logPath = join(logDir, 'stderr');
  const log = openSync(logPath, 'w');
  let child: ChildProcess;
  try {
    child = spawn(binary, [...args], { stdio: ['ignore', 'ignore', log], windowsHide: true });
  } finally {
    closeSync(log);
  }
  const exited = new Promise<string>((resolve) => {
    const tell = (how: string): void => {
      const said = (textOf(logPath) ?? '').trim().slice(-STDERR_TAIL_CHARS);
      rmSync(logDir, { recursive: true, force: true });
      resolve(said === '' ? how : `${how}: ${said}`);
    };
    child.on('error', (error) => {
      // Only a child that never started ends here; a signal that could not be sent ends nothing.
      if (child.pid === undefined) tell(`the host could not be started (${error.message})`);
    });
    child.once('exit', (code, signal) => {
      tell(signal === null ? `exit code ${code}` : `stopped by ${signal}`);
    });
  });
  return {
    pid: child.pid,
    exited,
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

/** A loopback address and port for the host. The host answers any page that reaches it, so it
 *  does not listen where a page would look: the address is drawn anew for each open from the
 *  whole loopback block (macOS routes only `127.0.0.1`), the port is one the system had free. */
function freeEndpoint(): Promise<Endpoint> {
  const address =
    process.platform === 'darwin'
      ? '127.0.0.1'
      : `127.${randomInt(1, 255)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, address, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve({ address, port }));
    });
  });
}

const GET_MS = 2_000;
const GET_MAX_BYTES = 65_536;

function get(endpoint: Endpoint, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host: endpoint.address, port: endpoint.port, path, agent: false, timeout: GET_MS },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > GET_MAX_BYTES) request.destroy(new Error('the answer is too long'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('no answer in time')));
    request.on('error', reject);
  });
}

/** The real `HostDeps`. */
export function nodeHostDeps(): HostDeps {
  return {
    spawn: spawnHost,
    identify: identifyProcess,
    kill: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {
        // The process is gone or not ours to signal; the caller looks at it again either way.
      }
    },
    freeEndpoint,
    startGate,
    get,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  };
}
