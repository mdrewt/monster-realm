// The bundled host of a world this shell opens: a `spacetimedb-standalone` child process that
// keeps its data and keys in the world's directory and listens on 127.0.0.1 at the world's internal
// port, or at another one when a different program holds that, behind the host gate on the world's
// own port. A page is given the world only after the child proved it holds the world's key and a
// ping came back through the gate; the host is stopped with the world.
//
// docs/DECISIONS.md "The host gate is the only door to a bundled host".
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createPrivateKey, randomInt, randomUUID, sign } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile, readlink } from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import type { OpenedAddress } from './bridgeHandlers';
import { content_security_policy } from './core';
import {
  DB_NAME,
  type Endpoint,
  type Gate,
  type GateOptions,
  HOST_ISSUER,
  startGate,
} from './hostGate';
import { tokenIdentity } from './publish';

export interface World {
  readonly db: string;
  /** The world's fixed loopback port: the one its page dials, where the gate listens. */
  readonly port: number;
  /** The port its host listens on when no other program holds it; absent until an open of a
   *  world made without one chooses it. */
  readonly internalPort?: number;
}

/** The JSON object `text` holds when its keys are exactly `keys`, or those and any of
 *  `optional`; else `undefined`. */
function objectWith(
  text: string,
  keys: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const own = Object.keys(value);
  if (!keys.every((key) => own.includes(key))) return undefined;
  if (!own.every((key) => keys.includes(key) || optional.includes(key))) return undefined;
  return value as Record<string, unknown>;
}

const isPort = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1024 && (value as number) <= 65_535;

/** The world `world.json`'s text describes; throws an `Error` saying what is wrong. The text
 *  must be a JSON object of `db` (a string matching `^[A-Za-z0-9_-]{1,64}$`), `port` (an integer
 *  from 1024 to 65535) and optionally `internalPort` (the same), with no other key. */
export function parseWorld(text: string): World {
  const value = objectWith(text, ['db', 'port'], ['internalPort']);
  if (value === undefined) {
    throw new Error('it is not a JSON object of db, port and optionally internalPort');
  }
  const { db, port, internalPort } = value;
  if (typeof db !== 'string' || !DB_NAME.test(db)) throw new Error('its db is not a world name');
  if (!isPort(port)) throw new Error('its port is not a whole number from 1024 to 65535');
  if (!Object.hasOwn(value, 'internalPort')) return { db, port };
  if (!isPort(internalPort)) {
    throw new Error('its internalPort is not a whole number from 1024 to 65535');
  }
  return { db, port, internalPort };
}

/** The ports browsers connect no page to, though not every version refuses all of them. */
export const CHROMIUM_RESTRICTED: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

/** The ports a world's host is given first: Chromium connects a page to none of them, whatever
 *  listens there. It does connect to 4190 and 6679 (Chromium 156). */
export const INTERNAL_PORTS: readonly number[] = [...CHROMIUM_RESTRICTED].filter(
  (port) => port >= 1024 && port !== 4190 && port !== 6679,
);

export interface PortDeps {
  /** Whether `127.0.0.1:<port>` can be listened on now. */
  portFree(port: number): Promise<boolean>;
  /** A port of `127.0.0.1` the system had free. */
  anyPort(): Promise<number>;
  /** A whole number from 0 to `n - 1`. */
  randomBelow(n: number): number;
}

/** A free port for a world's host, none of `except`. The host answers every origin, so the port
 *  is one browsers connect no page to while any of those is free, tried from a random one on so
 *  that worlds do not all share one; only with all of them taken is it any free port. */
export async function freeInternalPort(deps: PortDeps, except: readonly number[]): Promise<number> {
  const from = deps.randomBelow(INTERNAL_PORTS.length);
  for (const port of [...INTERNAL_PORTS.slice(from), ...INTERNAL_PORTS.slice(0, from)]) {
    if (!except.includes(port) && (await deps.portFree(port))) return port;
  }
  for (;;) {
    const port = await deps.anyPort();
    if (!except.includes(port)) return port;
  }
}

/** `ws://127.0.0.1:<port>`: the address the page dials, which is the gate. */
export function worldUri(world: World): string {
  return `ws://127.0.0.1:${world.port}`;
}

/** The shell document of a world this shell hosts, as JSON text. `telemetry`: its player turned
 *  telemetry on, which the document then says. */
export function localDocument(world: World, telemetry = false): string {
  return JSON.stringify({
    connection: {
      uri: worldUri(world),
      db: world.db,
      kind: 'local',
      ...(telemetry ? { telemetry: 'on' } : {}),
    },
    host: 'desktop',
  });
}

/** What the game window of a world this shell hosts is opened on: its document and its page's
 *  policy. The policy names the build's telemetry `endpoint` only for a world whose player turned
 *  telemetry on, and only in a build that names one (`''`: none); it throws for an endpoint the
 *  shell's rules refuse. */
export function hostedAddress(world: World, telemetry: boolean, endpoint: string): OpenedAddress {
  const uri = worldUri(world);
  return {
    documentJson: localDocument(world, telemetry),
    policy:
      telemetry && endpoint !== ''
        ? content_security_policy(uri, endpoint)
        : content_security_policy(uri),
    uri,
  };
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
/** A TOML key as a line may spell it: bare or quoted. */
const key = (name: string): string => `(?:${name}|"${name}"|'${name}')`;
const MODULE_HTTP_HEADER = new RegExp(`^\\s*\\[\\s*${key('module-http')}\\s*\\]\\s*(?:#.*)?\\r?$`);
/** `module-http` set as a dotted key or an inline table, which is no `[module-http]` table. */
const MODULE_HTTP_KEY = new RegExp(`^\\s*${key('module-http')}\\s*[.=]`);
const TABLE_HEADER = /^\s*\[\[?[^\]]*\]\]?\s*(?:#.*)?\r?$/;
const ENABLED = new RegExp(`^\\s*${key('enabled')}\\s*=`);

/** `config.toml` with module HTTP on. With no file yet, the `[module-http]` table alone.
 *  Otherwise `existing` with exactly one uncommented `enabled` line in that table, reading
 *  `enabled = true` (a file without the table gets it appended); every other line stays as it is
 *  and where it is, so the host's own settings, its log settings among them, are kept.
 *
 *  The file is read a line at a time, not parsed: a file that sets `module-http` as a dotted key
 *  or an inline table is refused (throws) and left for its author, and a value spread over lines
 *  that look like a table header or an `enabled` key is edited as if they were one: such a file
 *  is its author's to keep right. */
export function hostConfig(existing: string | undefined): string {
  if (existing === undefined) return MODULE_HTTP;
  const lines = existing.split('\n');
  const firstTable = lines.findIndex((line) => TABLE_HEADER.test(line));
  const topLevel = firstTable < 0 ? lines : lines.slice(0, firstTable);
  if (topLevel.some((line) => MODULE_HTTP_KEY.test(line))) {
    throw new Error(
      "the host's config.toml sets module-http outside a [module-http] table; write it as that table",
    );
  }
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
  const field = procFields(stat)[22 - 3];
  return field !== undefined && /^\d+$/.test(field) ? field : undefined;
}

/** The fields of a `/proc/<pid>/stat` text from field 3 on; none when the text has no name. */
function procFields(stat: string): string[] {
  const name = stat.lastIndexOf(')');
  return name < 0
    ? []
    : stat
        .slice(name + 1)
        .trim()
        .split(/\s+/);
}

/** `PF_EXITING` among a task's flags. */
const EXITING_FLAG = 0x4;

/** Whether the process of this `/proc/<pid>/stat` text has begun to exit and may still hold its
 *  files, a lock on its data directory among them: its main thread is exiting (field 9, the
 *  flags) and is not yet a zombie, or is a zombie (field 3) while other threads have not finished
 *  (field 20). The kernel takes the executable link from such a process before its files. */
export function procExiting(stat: string): boolean {
  const fields = procFields(stat);
  const whole = (field: string | undefined): number | undefined =>
    field !== undefined && /^\d+$/.test(field) ? Number(field) : undefined;
  const flags = whole(fields[9 - 3]);
  const threads = whole(fields[20 - 3]);
  if (flags === undefined || threads === undefined) return false;
  const state = fields[3 - 3];
  return state === 'Z' || state === 'X' ? threads > 1 : (flags & EXITING_FLAG) !== 0;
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

/** How long a query may take: the first PowerShell a busy machine starts can need seconds. Less
 *  than the app gives a quit (./main `QUIT_STOP_MS`), which may have to wait for one. */
const QUERY_MS = 10_000;

/** What `command` prints, or `undefined` when it fails or takes too long. */
function printed(command: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      // One spelling of a start time whatever the system's language and time zone.
      { timeout: QUERY_MS, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
  });
}

/** What `linuxIdentity` asks of the system. */
export interface ProcDeps {
  /** The target of the link at `path`; rejects with the system's error. */
  readLink(path: string): Promise<string>;
  /** The text of the file at `path`; rejects with the system's error. */
  readText(path: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  /** Told why a process was given up on. */
  log(line: string): void;
}

const PROC: ProcDeps = {
  readLink: (path) => readlink(path),
  readText: (path) => readFile(path, 'utf8'),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => console.error(line),
};

/** How often a process whose entry could not be read is read again, and how long between. */
const READ_AGAIN = 200;
const READ_AGAIN_MS = 10;

const codeOf = (error: unknown): string =>
  (error as NodeJS.ErrnoException | undefined)?.code ?? messageOf(error);

/** What a read of a process that is gone, or hidden from this user, fails with. */
const NO_ENTRY: ReadonlySet<string> = new Set(['ENOENT', 'ESRCH', 'EACCES', 'EPERM']);

/** Whether the process of this `/proc/<pid>/status` text runs as this user: its real, effective
 *  and saved user ids are all this process's. The kernel shows its executable to no other. */
function runsAsThisUser(status: string): boolean {
  const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status)?.slice(1);
  return ids?.every((id) => Number(id) === process.geteuid?.()) === true;
}

/** Whether reading `pid` again could still identify it, asked once a read of it has failed. Not
 *  one that is gone, finished but not collected by its parent, or another user's. One that is
 *  exiting could, and has to be waited for: it is gone only once it has let go of its files, or a
 *  host started in its place would find the lock held. */
async function worthReadingAgain(pid: number, deps: ProcDeps): Promise<boolean> {
  try {
    const stat = await deps.readText(`/proc/${pid}/stat`);
    const [state] = procFields(stat);
    if ((state === 'Z' || state === 'X') && !procExiting(stat)) return false;
    return runsAsThisUser(await deps.readText(`/proc/${pid}/status`));
  } catch (error) {
    // Any other failure, as with no file descriptor free, says nothing about the process.
    return !NO_ENTRY.has(codeOf(error));
  }
}

/** The identity of the Linux process `pid`, or `undefined` when it is gone, another user's or
 *  could not be read for `READ_AGAIN` waits, which is logged. */
export async function linuxIdentity(
  pid: number,
  deps: ProcDeps = PROC,
): Promise<ProcessIdentity | undefined> {
  for (let waits = 0; ; waits++) {
    try {
      const [exe, stat, boot] = await Promise.all([
        deps.readLink(`/proc/${pid}/exe`),
        deps.readText(`/proc/${pid}/stat`),
        deps.readText('/proc/sys/kernel/random/boot_id'),
      ]);
      const started = procStartTime(stat);
      if (started === undefined) return undefined;
      // The kernel marks the link of a binary whose file was replaced, as an update does.
      const executable = exe.endsWith(' (deleted)') ? exe.slice(0, -' (deleted)'.length) : exe;
      // Start times count from the boot, so the boot is part of the time.
      return { executable, startedAt: `${boot.trim()}:${started}` };
    } catch (error) {
      if (!(await worthReadingAgain(pid, deps))) return undefined;
      if (waits === READ_AGAIN) {
        deps.log(`process ${pid} could not be identified: ${codeOf(error)}`);
        return undefined;
      }
      await deps.sleep(READ_AGAIN_MS);
    }
  }
}

/** A Windows system tool by its full path, `name` being relative to System32: a bare name would
 *  also find a program of that name in the current directory or on the search path. */
export function systemTool(name: string): string {
  const root = process.env.SystemRoot ?? '';
  return win32.join(/^[a-z]:\\/i.test(root) ? root : 'C:\\Windows', 'System32', `${name}.exe`);
}

/** What `windowsProcess` asks of the system. */
export interface WindowsDeps {
  /** What the program at `path` prints, or `undefined` when it fails or takes too long. */
  query(path: string, args: readonly string[]): Promise<string | undefined>;
  /** Whether a process has this pid now, `pid` being at most `MAX_PID`. */
  alive(pid: number): boolean;
}

/** The greatest pid a signal can be sent to: Node refuses a greater one. */
const MAX_PID = 2 ** 31 - 1;

const WINDOWS: WindowsDeps = {
  query: printed,
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return codeOf(error) !== 'ESRCH';
    }
  },
};

/** The identity of the Windows process `pid`, or `undefined` when there is none, or one whose
 *  program Windows does not tell this user, as a system service's. Rejects when the query failed
 *  while a process has that pid: taking it for gone would leave a host running with nothing
 *  recording it. */
export async function windowsProcess(
  pid: number,
  deps: WindowsDeps = WINDOWS,
): Promise<ProcessIdentity | undefined> {
  if (pid > MAX_PID || !deps.alive(pid)) return undefined;
  const stdout = await deps.query(systemTool('WindowsPowerShell\\v1.0\\powershell'), [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { $p.ExecutablePath; $p.CreationDate.ToUniversalTime().Ticks }`,
  ]);
  if (stdout !== undefined) return windowsIdentity(stdout);
  if (!deps.alive(pid)) return undefined;
  throw new Error(
    `Windows did not say whether process ${pid} is an earlier host of this world; try again, or restart the computer first`,
  );
}

/** The executable and start time of the running process `pid`, or `undefined` when there is no
 *  such process or this system cannot say. Together they tell one process from every other that
 *  ever holds the same pid. Rejects as `windowsProcess` does. */
export async function identifyProcess(pid: number): Promise<ProcessIdentity | undefined> {
  if (!Number.isInteger(pid) || pid < 1) return undefined;
  if (process.platform === 'linux') return linuxIdentity(pid);
  if (process.platform === 'win32') return windowsProcess(pid);
  if (process.platform === 'darwin') {
    const stdout = await printed('ps', ['-o', 'lstart=', '-o', 'comm=', '-p', String(pid)]);
    return stdout === undefined ? undefined : macIdentity(stdout);
  }
  return undefined;
}

export interface HostChild {
  readonly pid: number | undefined;
  /** Resolves once `pid` runs the host's own program in place of the one that starts it, or once
   *  the child has exited; absent when it runs the host's program from the start, or never
   *  started. */
  readonly started?: Promise<void>;
  /** Resolves, once the child has exited or could not be started, with why (for the player:
   *  the exit code or signal and the last of what it wrote to stderr). Never rejects. */
  readonly exited: Promise<string>;
  kill(signal: 'SIGTERM' | 'SIGKILL'): void;
}

export interface HostDeps {
  /** Start `binary` with `args`. A binary that is missing or not executable gives a child whose
   *  `pid` is `undefined` and whose `exited` resolves; on Linux an executable file the system
   *  cannot run gives one that aborts. */
  spawn(binary: string, args: readonly string[]): HostChild;
  identify(pid: number): Promise<ProcessIdentity | undefined>;
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  /** Whether `127.0.0.1:<port>` can be listened on now. */
  portFree(port: number): Promise<boolean>;
  /** A free port of `127.0.0.1` for the host, none of `except` (`freeInternalPort`). */
  internalPort(except: readonly number[]): Promise<number>;
  startGate(options: GateOptions): Promise<Gate>;
  /** `GET http://<address>:<port><path>`; rejects when nothing answers. */
  get(
    endpoint: Endpoint,
    path: string,
  ): Promise<{ readonly status: number; readonly body: string }>;
  /** Hand `token` to the host's token exchange: `POST /v1/identity/websocket-token` with it as the
   *  bearer. Rejects when nothing answers. */
  exchange(
    host: Endpoint,
    token: string,
  ): Promise<{ readonly status: number; readonly body: string }>;
  sleep(ms: number): Promise<void>;
}

/** A world that was not opened; `message` is what the player is told. */
export class WorldRefusal extends Error {}

export interface OpeningWorld {
  /** Resolves with the world once its page may open; rejects with a `WorldRefusal`. */
  readonly opened: Promise<World>;
  /** Resolves once this open is over: after `close()`, after a refusal's cleanup, or when the
   *  host exited by itself after the world opened. The gate is closed by then, and the host has
   *  exited unless it outlived both signals (its record is then kept). Never rejects. */
  readonly ended: Promise<void>;
  /** Stop the gate and the host this call started and remove its record; during the opening it
   *  ends the opening (`opened` rejects with a `WorldRefusal`). A host that is running has been
   *  sent SIGTERM by the time this returns, whatever the gate's close still waits on. Safe to
   *  call more than once; resolves when `ended` does. */
  close(): Promise<void>;
}

/** How often a stopping process is looked at, and how many looks each signal gets. */
const STOP_POLL_MS = 50;
const STOP_POLLS = 100;
/** How often a starting host is looked at, first until its program runs and then by a ping, and
 *  how many looks each gets. */
const START_POLL_MS = 10;
const START_POLLS = 1500;
const NO_ANSWER = 'the host did not answer in time';
/** How many children an opening may start, each on another port, while the ones before it found
 *  theirs taken. */
const HOST_TRIES = 4;

const sameProcess = (a: ProcessIdentity | undefined, b: ProcessIdentity): boolean =>
  a !== undefined && a.executable === b.executable && a.startedAt === b.startedAt;

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Flush `path`'s directory entry (or a directory's own entries) to disk; a system that cannot
 *  open a directory for it is left to flush in its own time. */
export function flushDirectory(path: string): void {
  try {
    const fd = openSync(path, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Windows opens no directory this way.
  }
}

/** Write `path` whole or not at all, for the user alone, and have it on disk before returning; in
 *  place of a link at `path` or at the scratch name, never through one. */
export function writeWholeSync(path: string, text: string): void {
  const scratch = `${path}.tmp`;
  rmSync(scratch, { force: true });
  const fd = openSync(scratch, 'wx', 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(scratch, path);
  flushDirectory(dirname(path));
}

/** The text of the file at `path`, or `undefined` when it cannot be read. */
export const textOf = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

/** What a caller does to a world while `openWorld` holds it. A step that rejects ends the opening
 *  as a refusal with the step's own message. */
export interface OpenSteps {
  /** With the world's port held and no recorded earlier host of the world running; before the
   *  world's `data/` is made or its host starts. */
  beforeHost?(): Promise<void>;
  /** Once the host has answered with this world's key; before the ping through the gate and
   *  before `opened` resolves. `host` is where the host listens. */
  withHost?(host: Endpoint): Promise<void>;
  /** Called by `close()` while a step runs, to end what the step waits on. */
  abort?(): void;
}

/** A child an opening started, and why it exited once it has. */
interface StartedChild {
  readonly host: HostChild;
  exit?: string;
}

const HOST_NAME = /(?:^|[\\/])spacetimedb-standalone(?:\.exe)?$/i;

/** The pid in `<dir>/data/spacetime.pid` when the process holding it is a `spacetimedb-standalone`
 *  (by its executable's file name); else `undefined`. The host writes that file itself, so it
 *  names a host no shell recorded. */
export async function unrecordedHost(
  dir: string,
  deps: Pick<HostDeps, 'identify'>,
): Promise<number | undefined> {
  const text = textOf(join(dir, 'data', 'spacetime.pid'))?.trim();
  if (text === undefined || !/^[1-9]\d{0,9}$/.test(text)) return undefined;
  const pid = Number(text);
  const identity = await deps.identify(pid);
  return identity !== undefined && HOST_NAME.test(identity.executable) ? pid : undefined;
}

const unrecordedRefusal = (pid: number): WorldRefusal =>
  new WorldRefusal(
    `a host of this world (process ${pid}) is running and this app did not start it; end that process and try again`,
  );

const portRefusal = (port: number, error: unknown): WorldRefusal =>
  (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
    ? new WorldRefusal(
        `port ${port} is in use by another program, or this world is already open; close that program and try again`,
      )
    : new WorldRefusal(`port ${port} could not be opened: ${messageOf(error)}`);

const segment = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A token the world's key signs for the subject `nonce`. It names no `hex_identity`, which every
 *  token a host mints does, so sent back as it is it is no answer. */
function challengeToken(privateKeyPem: string, nonce: string): string {
  const signed = `${segment({ typ: 'JWT', alg: 'ES256' })}.${segment({
    sub: nonce,
    iss: HOST_ISSUER,
    aud: [],
    iat: 0,
  })}`;
  const signature = sign('sha256', Buffer.from(signed), {
    key: createPrivateKey(privateKeyPem),
    dsaEncoding: 'ieee-p1363',
  });
  return `${signed}.${signature.toString('base64url')}`;
}

/** Whether `body` answers the challenge `nonce`: it holds a token the world's key signed for that
 *  subject, as a host mints them. */
function answersChallenge(body: string, nonce: string, publicKeyPem: string): boolean {
  try {
    const { token } = JSON.parse(body) as { token?: unknown };
    if (typeof token !== 'string' || tokenIdentity(token, publicKeyPem) === undefined) return false;
    const claims = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString();
    return (JSON.parse(claims) as { sub?: unknown }).sub === nonce;
  } catch {
    return false;
  }
}

/** What a host says of a port or an address it could not bind. */
const PORT_IN_USE = /\b(?:port \d+|address) (?:is )?already in use\b/i;

/** Stop the host an earlier shell left running in `dir` and remove its record; a process that is
 *  not that host is left alone. `step` runs between two looks and may throw to end the wait. */
async function stopRecordedHost(dir: string, deps: HostDeps, step: () => void): Promise<void> {
  const recordPath = join(dir, 'host.json');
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
}

/** Take the closed world in `dir` for a change no host may run beside (its removal): hold its
 *  port, stop the host an earlier shell recorded, then refuse beside a host nothing recorded.
 *  Rejects with a `WorldRefusal`, the port released, when the port is held (the world is open),
 *  the recorded host cannot be stopped or an unrecorded one runs. A directory with no readable
 *  `world.json` has no port to hold: the other two checks still run. Resolves with the release,
 *  which may be called more than once. */
export async function takeWorld(
  dir: string,
  origin: string,
  deps: HostDeps,
): Promise<() => Promise<void>> {
  let world: World | undefined;
  try {
    world = parseWorld(textOf(join(dir, 'world.json')) ?? '');
  } catch {
    // No port is known for it, so none can be held.
  }
  let gate: Gate | undefined;
  if (world !== undefined) {
    try {
      // A gate with no host: it holds the port and carries nothing.
      const host = (): undefined => undefined;
      gate = await deps.startGate({ port: world.port, origin, db: world.db, host });
    } catch (error) {
      throw portRefusal(world.port, error);
    }
  }
  let released: Promise<void> | undefined;
  const release = (): Promise<void> => {
    released ??= (async () => {
      await gate?.close().catch(() => undefined);
    })();
    return released;
  };
  try {
    await stopRecordedHost(dir, deps, () => undefined);
    const stray = await unrecordedHost(dir, deps);
    if (stray !== undefined) throw unrecordedRefusal(stray);
  } catch (error) {
    await release();
    throw error instanceof WorldRefusal ? error : new WorldRefusal(messageOf(error));
  }
  return release;
}

/** Open the world in `dir` with the host at `binary`, for a page at `origin`. Returns at once.
 *
 *  The order is the safety of it: the gate takes the world's port before anything else is
 *  touched, so a second shell on the same world stops here and leaves the first one's host and
 *  record alone; a host an earlier shell left running is stopped only when the process holding
 *  the recorded pid has the recorded executable and start time. With `steps`, a host nothing
 *  recorded refuses the opening before the first step, and the steps run inside that order.
 *
 *  Only then is the world's internal port looked at, so the world's own earlier host is never
 *  taken for another program. A port another program holds, or takes before the host binds it, is
 *  left to it and the host started on another, for this open alone. Whoever listens there may
 *  answer first, so until it has signed a nonce with the world's key the gate forwards nothing to
 *  it and no step is given its address. */
export function openWorld(
  dir: string,
  binary: string,
  origin: string,
  deps: HostDeps,
  steps?: OpenSteps,
): OpeningWorld {
  const recordPath = join(dir, 'host.json');
  let gate: Gate | undefined;
  /** The child started last. */
  let child: StartedChild | undefined;
  /** Where the child listens, once it has proved that it does. */
  let proven: Endpoint | undefined;
  let closeAsked = false;
  let tellClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    tellClosed = resolve;
  });
  let opening = true;
  let stopping: Promise<void> | undefined;

  /** Whether `running` exits within `STOP_POLLS` looks. */
  const exitsSoon = async (running: StartedChild): Promise<boolean> => {
    for (let poll = 0; poll < STOP_POLLS && running.exit === undefined; poll++) {
      await Promise.race([running.host.exited, deps.sleep(STOP_POLL_MS)]);
    }
    return running.exit !== undefined;
  };

  /** Whether the child has been told to stop. */
  let signalled = false;
  /** Tell a child that is running to stop, once. */
  const signal = (): void => {
    if (signalled || child === undefined || child.exit !== undefined) return;
    signalled = true;
    child.host.kill('SIGTERM');
  };

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      // The gate's close is begun and the host told to stop before anything is awaited: a gate
      // that never closes, or a process that runs no further turn, leaves a host that was signalled.
      const gateClosed = (async () => gate?.close())().catch(() => undefined);
      try {
        signal();
        if (child === undefined) return;
        if (!(await exitsSoon(child))) {
          child.host.kill('SIGKILL');
          await exitsSoon(child);
        }
        // A child that outlived both signals keeps its record, for the next start to stop it.
        if (child.exit !== undefined) rmSync(recordPath, { force: true });
      } finally {
        await gateClosed;
      }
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

  /** The refusal of an opening whose host exited, with what it said. */
  const exitedRefusal = (how: string): WorldRefusal =>
    new WorldRefusal(`the host stopped while starting: ${how}`);
  const stillRunning = (): void => {
    if (child?.exit !== undefined) throw exitedRefusal(child.exit);
  };

  /** Between two steps: the place where a `close()` during the opening ends it. */
  const step = (): void => {
    if (closeAsked) throw new WorldRefusal('the world was closed while it was opening');
  };

  /** Whether a caller's step is running, so a `close()` can end what it waits on. */
  let stepping = false;
  const inStep = async (work: Promise<void> | undefined): Promise<void> => {
    stepping = true;
    try {
      await work;
    } finally {
      stepping = false;
    }
  };

  /** What `asked` answers, or `undefined` once it failed, `running` exited or `close()` was
   *  called: a program that never answers holds up neither. */
  const heard = <T>(running: StartedChild, asked: Promise<T>): Promise<T | undefined> =>
    Promise.race([
      asked.catch(() => undefined),
      running.host.exited.then(() => undefined),
      closed.then(() => undefined),
    ]);

  /** Whether the program at `host` holds this world's keys: it answers with the public one and
   *  signs a new nonce with the private one. A child that is alive does not prove who listens at
   *  its address, and the public key is anyone's to read; an answer kept from an earlier host of
   *  the world names no new nonce. */
  const holdsKeys = async (running: StartedChild, host: Endpoint): Promise<boolean> => {
    const publicKey = textOf(join(dir, 'keys', 'id_ecdsa.pub'))?.trim();
    const told = await heard(running, deps.get(host, '/v1/identity/public-key'));
    if (publicKey === undefined || publicKey === '') return false;
    if (told?.status !== 200 || told.body.trim() !== publicKey) return false;
    const nonce = randomUUID();
    let challenge: string;
    try {
      challenge = challengeToken(readFileSync(join(dir, 'keys', 'id_ecdsa'), 'utf8'), nonce);
    } catch {
      throw new WorldRefusal("this world's private key (keys/id_ecdsa) cannot be used");
    }
    const answer = await heard(running, deps.exchange(host, challenge));
    return answer?.status === 200 && answersChallenge(answer.body, nonce, publicKey);
  };

  /** Start a child listening at `host` and wait until it proved it does. When another program has
   *  that port the child exits: resolves with what it said, its record gone with it. */
  const startAt = async (host: Endpoint): Promise<string | undefined> => {
    const running: StartedChild = {
      host: deps.spawn(binary, hostArguments(dir, host)),
    };
    child = running;
    void running.host.exited.then((text) => {
      running.exit = text;
    });

    // The record names the program the child runs, so it waits until that is the host's.
    if (running.host.started !== undefined) {
      let waiting = true;
      const waited = heard(running, running.host.started).then(() => {
        waiting = false;
      });
      for (let poll = 0; poll < START_POLLS && waiting; poll++) {
        await Promise.race([waited, deps.sleep(START_POLL_MS)]);
      }
      if (waiting) throw new WorldRefusal(NO_ANSWER);
    }
    step();
    const { pid } = running.host;
    if (typeof pid === 'number') {
      // A host that cannot be identified is opened with no record.
      const identity = await heard(running, deps.identify(pid));
      if (identity !== undefined && running.exit === undefined) {
        const record: HostRecord = { pid, ...identity };
        writeWholeSync(recordPath, JSON.stringify(record));
      }
    }

    let answered = false;
    for (let poll = 0; poll < START_POLLS; poll++) {
      step();
      if (running.exit !== undefined) {
        const taken = PORT_IN_USE.test(running.exit) || !(await deps.portFree(host.port));
        if (!taken) throw exitedRefusal(running.exit);
        rmSync(recordPath, { force: true });
        return running.exit;
      }
      const ping = await heard(running, deps.get(host, '/v1/ping'));
      answered = ping?.status === 200;
      // A wrong answer is not the end while the child lives: one that finds its port taken exits
      // by itself, later than another program answers.
      if (answered && (await holdsKeys(running, host))) return undefined;
      await deps.sleep(START_POLL_MS);
    }
    stillRunning();
    throw new WorldRefusal(answered ? "another program answers at the host's address" : NO_ANSWER);
  };

  /** Start the world's host on `internalPort`, or on another port when a different program has
   *  that one, and resolve with where it listens. */
  const started = async (internalPort: number): Promise<Endpoint> => {
    const tried: number[] = [];
    let port = internalPort;
    if (!(await deps.portFree(port))) port = await deps.internalPort([port]);
    for (;;) {
      step();
      const host = { address: '127.0.0.1', port };
      const taken = await startAt(host);
      if (taken === undefined) return host;
      tried.push(port);
      if (tried.length === HOST_TRIES) {
        throw new WorldRefusal(
          `other programs took each of the ${HOST_TRIES} ports its host was started on; try again (${taken})`,
        );
      }
      port = await deps.internalPort(tried);
    }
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
    try {
      gate = await deps.startGate({
        port: world.port,
        origin,
        db: world.db,
        host: () => (child?.exit === undefined ? proven : undefined),
      });
    } catch (error) {
      throw portRefusal(world.port, error);
    }

    step();
    await stopRecordedHost(dir, deps, step);

    if (steps !== undefined) {
      step();
      const stray = await unrecordedHost(dir, deps);
      if (stray !== undefined) throw unrecordedRefusal(stray);
      step();
      await inStep(steps.beforeHost?.());
    }

    step();
    const configPath = join(dir, 'data', 'config.toml');
    mkdirSync(join(dir, 'data'), { recursive: true });
    const config = textOf(configPath);
    if (config === undefined && existsSync(configPath)) {
      // Replacing it would lose settings this shell could not read.
      throw new WorldRefusal("the host's config.toml cannot be read");
    }
    const wanted = hostConfig(config);
    if (wanted !== config) writeWholeSync(configPath, wanted);

    let { internalPort } = world;
    if (internalPort === undefined) {
      internalPort = await deps.internalPort([world.port]);
      world = { ...world, internalPort };
      writeWholeSync(worldPath, JSON.stringify(world));
    }
    const host = await started(internalPort);
    proven = host;

    if (steps?.withHost !== undefined) {
      step();
      await inStep(steps.withHost(host));
      step();
      stillRunning();
    }

    step();
    const through = await deps
      .get({ address: '127.0.0.1', port: world.port }, '/v1/ping')
      .catch(() => undefined);
    step();
    if (through?.status !== 200) {
      throw new WorldRefusal('the host did not answer through the gate');
    }
    stillRunning();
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
      else void child?.host.exited.then(end);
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
      tellClosed();
      if (stepping) steps?.abort?.();
      if (opening) signal();
      else end();
      return ended;
    },
  };
}

/** How much of what the host wrote to stderr the player is told. */
const STDERR_TAIL_CHARS = 2_000;
/** Control characters but the line break and the tab: the host's words go to a terminal. */
const CONTROL = /[^\P{Cc}\n\t]/gu;

/** What a Node process runs to become the program its arguments name, keeping its pid. Electron
 *  leaves most of its sockets, pipes and profile files open in a child it starts, and a host that
 *  holds them keeps the app's other processes alive after the main one has died: this closes every
 *  one but stdio. Those marked close-on-exec (the flag 0o2000000) close by themselves at the
 *  replacement, and the pipe the parent watches is one of them: Node marks it at its own start. */
const BECOME_PROGRAM = `
const fs = require('node:fs');
for (const fd of fs.readdirSync('/proc/self/fd').map(Number)) {
  if (fd <= 2) continue;
  try {
    const info = fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8');
    if ((parseInt(/^flags:\\s*(\\d+)/m.exec(info)[1], 8) & 0o2000000) === 0) fs.closeSync(fd);
  } catch {
    // The listing's own, closed by now.
  }
}
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
process.execve(process.argv[1], process.argv.slice(1), env);
`;

/** Whether `path` is a file this user may execute. */
function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Start `binary` as the host. On Linux the child is first this program's own executable run as
 *  Node (Electron does that while its RunAsNode fuse is on, as it is by default), which then
 *  becomes the host (`BECOME_PROGRAM`). A binary that cannot be executed is started directly, for
 *  the system's own error: a replacement that fails aborts the process. */
function spawnHost(binary: string, args: readonly string[], detached = false): HostChild {
  // stderr goes to a file, not a pipe: a host must not be bound to the life of the shell that
  // reads it (a shell that died leaves a host the next start stops by its record). On Windows
  // Node ends a host that is not `detached` with the shell, however the shell ends.
  const logDir = mkdtempSync(join(tmpdir(), 'mr-host-'));
  const logPath = join(logDir, 'stderr');
  const forget = (): void => {
    try {
      rmSync(logDir, { recursive: true, force: true });
    } catch {
      // A file another program holds open stays in the system's temporary directory.
    }
  };
  let child: ChildProcess;
  try {
    const log = openSync(logPath, 'w');
    try {
      child =
        process.platform === 'linux' && isExecutableFile(binary)
          ? spawn(process.execPath, ['-e', BECOME_PROGRAM, '--', binary, ...args], {
              stdio: ['ignore', 'ignore', log, 'pipe'],
              env: { ...process.env, NODE_OPTIONS: undefined, ELECTRON_RUN_AS_NODE: '1' },
              detached,
            })
          : spawn(binary, [...args], {
              stdio: ['ignore', 'ignore', log],
              windowsHide: true,
              detached,
            });
    } finally {
      closeSync(log);
    }
  } catch (error) {
    forget();
    throw error;
  }
  const exited = new Promise<string>((resolve) => {
    const tell = (how: string): void => {
      const said = (textOf(logPath) ?? '').replace(CONTROL, '').trim().slice(-STDERR_TAIL_CHARS);
      resolve(said === '' ? how : `${how}: ${said}`);
      forget();
    };
    child.on('error', (error) => {
      // Only a child that never started ends here; a signal that could not be sent ends nothing.
      if (child.pid === undefined) tell(`the host could not be started (${error.message})`);
    });
    child.once('exit', (code, signal) => {
      tell(signal === null ? `exit code ${code}` : `stopped by ${signal}`);
    });
  });
  // Closed at the other end by the replacement, or by the exit. A child with no pid may have no
  // stdio at all.
  const pipe = child.pid === undefined ? undefined : child.stdio[3];
  const started =
    pipe instanceof net.Socket
      ? new Promise<void>((resolve) => {
          pipe.on('error', () => undefined);
          pipe.once('close', () => resolve());
          pipe.resume();
        })
      : undefined;
  return {
    pid: child.pid,
    started,
    exited,
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

/** Listen on `127.0.0.1:<port>` for a moment and resolve with the port that was given: `port`, or
 *  one the system chose for 0. Rejects when it cannot be listened on. */
function boundPort(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => {
      const bound = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(bound));
    });
  });
}

/** The real `PortDeps`. */
const PORTS: PortDeps = {
  portFree: (port) =>
    boundPort(port).then(
      () => true,
      () => false,
    ),
  anyPort: () => boundPort(0),
  randomBelow: (n) => randomInt(n),
};

/** What of the real dependencies finds a host its port: `HostDeps`' and ./worlds `CreateDeps`'. */
export const nodePorts: Pick<HostDeps, 'portFree' | 'internalPort'> = {
  portFree: PORTS.portFree,
  internalPort: (except) => freeInternalPort(PORTS, except),
};

const GET_MS = 2_000;
const GET_MAX_BYTES = 65_536;

function ask(
  endpoint: Endpoint,
  path: string,
  options: Pick<http.RequestOptions, 'method' | 'headers'> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const fail = (why: string): void => {
      reject(new Error(why));
      request.destroy();
    };
    const request = http.request(
      { ...options, host: endpoint.address, port: endpoint.port, path, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > GET_MAX_BYTES) fail('the answer is too long');
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
        });
      },
    );
    // A limit on the whole answer, so one that trickles in ends too. A connection that closes
    // with no answer (a 101 ends that way, with no error) ends the wait at once.
    const late = setTimeout(() => fail('no answer in time'), GET_MS);
    request.on('close', () => {
      clearTimeout(late);
      fail('the connection closed with no answer');
    });
    request.on('error', reject);
    request.end();
  });
}

/** The real `HostDeps`. With `detached`, the host leads a process group of its own (a session of
 *  its own on POSIX): a signal a terminal sends its foreground group reaches the caller alone,
 *  which then stops the host itself. */
export function nodeHostDeps(options: { readonly detached?: boolean } = {}): HostDeps {
  return {
    spawn: (binary, args) => spawnHost(binary, args, options.detached === true),
    identify: identifyProcess,
    kill: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {
        // The process is gone or not ours to signal; the caller looks at it again either way.
      }
    },
    ...nodePorts,
    startGate,
    get: (endpoint, path) => ask(endpoint, path),
    exchange: (host, token) =>
      ask(host, '/v1/identity/websocket-token', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Length': 0 },
      }),
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  };
}
