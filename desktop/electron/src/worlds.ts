// The worlds this shell hosts: one directory each under the app's own data, named by an id the
// shell drew. `world.json` is the host's (./host); `state.json` holds the name the player gave,
// the module the data was last published with and that build's release ordinal, while an upgrade
// is unfinished the module it was moving to, and who the host lets join when the world is opened
// to friends; `owner-token` is the credential that published the world, kept for the user alone;
// `tls/` holds the world's key and certificate (./worldCert) and `tls/named` the set of names the
// world was last told (`nameWorld`). The copy of a world's data made before an upgrade lives beside
// the worlds, never inside one, and holds neither the token nor the key.
//
// docs/DECISIONS.md "A world's upgrade is undone from a copy, by one file's say".
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, win32 } from 'node:path';
import type { AccessRule, WorldSummary } from '../../launcher/src/bridge';
import {
  CHROMIUM_RESTRICTED,
  flushDirectory,
  messageOf,
  nodePorts,
  type OpenSteps,
  parseWorld,
  textOf,
  type World,
  WorldRefusal,
  writeWholeSync,
} from './host';
import type { Endpoint } from './hostGate';
import { isTokenShaped, type OwnerSession, PublishRefusal, tokenIdentity } from './publish';

export type { AccessRule, WorldSummary };
export { writeWholeSync };

export const WORLD_ID = /^[0-9a-f]{16}$/;
/** How every refusal of a world this build cannot move to its module begins. */
export const CANNOT_OPEN = 'this build cannot open this world';
/** How long a listed world may take to open, copying its data and publishing a module on the way,
 *  before the opening is ended and the host told. */
export const LISTED_OPEN_LIMIT_MS = 300_000;

/** Where the worlds and the copies of their data live: two directories side by side. */
export interface WorldPaths {
  readonly worlds: string;
  readonly backups: string;
}

export interface WorldState {
  readonly name: string;
  /** The SHA-256 of the module the world's data was last published with; `null` until its
   *  database has been created. */
  readonly module: string | null;
  /** The release ordinal of the build that published `module` over the data; absent on a world
   *  never published, and on one whose module was last published by a build that recorded none. */
  readonly ordinal?: number;
  readonly lastPlayed: number | null;
  /** The module an unfinished upgrade was moving to: from the moment its publish may have
   *  touched the data until the state that records the new module is written. */
  readonly upgrading?: string;
  /** The identity this shell admitted as its own player. */
  readonly player?: string;
  /** Who may join when the world is opened to friends: the host's choice, absent until made. */
  readonly access?: AccessRule;
  /** `'on'`: this world's player turned telemetry on. Absent: off, as in every world until its
   *  player says otherwise. */
  readonly telemetry?: 'on';
}

const HASH = /^[0-9a-f]{64}$/;
/** Whether `value` is a release ordinal: a safe integer of at least 1. */
const isOrdinal = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;
/** More than either of a world's two records ever holds. */
export const RECORD_MAX_BYTES = 65_536;

/** The text of one of a world's records at `path` (`state.json`, `world.json`, a certificate),
 *  or `undefined` unless it is a plain file of at most 64 KiB. Opened without following a link
 *  and without waiting: a pipe or an endless file put there must not hold up the process that
 *  lists the worlds. */
export function recordOf(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > RECORD_MAX_BYTES) return undefined;
    return readFileSync(fd, 'utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
const NAME_MAX_CHARS = 40;
/** Control and format characters (a bidi override is one), the two separators a line break can
 *  hide in, and half of a surrogate pair. */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
/** What shows as nothing by itself: marks, spaces, and the letters that are drawn blank. */
const BLANK = /[\p{M}\p{Z}\u115F\u1160\u3164\uFFA0\u2800]/gu;

/** Why `value` is not a world's name, or `undefined`: a string of 1 to 40 characters once
 *  trimmed, holding no control or format character, no line or paragraph separator and no half
 *  of a surrogate pair, and at least one character that shows as something. */
export function worldNameRefusal(value: unknown): string | undefined {
  if (typeof value !== 'string') return "a world's name must be text";
  const name = value.trim();
  const length = [...name].length;
  if (length === 0) return 'give the world a name';
  if (length > NAME_MAX_CHARS) return `a world's name may be at most ${NAME_MAX_CHARS} characters`;
  if (UNSHOWABLE.test(name) || name.replace(BLANK, '') === '') {
    return "a world's name may hold only characters that can be shown";
  }
  return undefined;
}

/** The state `state.json`'s text holds, or `undefined` for anything but a JSON object of exactly
 *  `name`, `module` (64 lowercase hex or null), `lastPlayed` (a non-negative safe integer or
 *  null) and optionally `ordinal` (a safe integer of at least 1), `upgrading` and `player` (64
 *  lowercase hex each), `access` (`open` or `password`) and `telemetry` (`on`). */
export function parseWorldState(text: string): WorldState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const known = [
    'name',
    'module',
    'ordinal',
    'lastPlayed',
    'upgrading',
    'player',
    'access',
    'telemetry',
  ];
  const keys = Object.keys(value);
  if (keys.some((key) => !known.includes(key))) return undefined;
  if (!['name', 'module', 'lastPlayed'].every((key) => keys.includes(key))) return undefined;
  const { name, module, ordinal, lastPlayed, upgrading, player, access, telemetry } =
    value as Record<string, unknown>;
  const hash = (field: unknown): field is string => typeof field === 'string' && HASH.test(field);
  if (typeof name !== 'string' || worldNameRefusal(name) !== undefined) return undefined;
  if (module !== null && !hash(module)) return undefined;
  if (keys.includes('ordinal') && !isOrdinal(ordinal)) return undefined;
  if (lastPlayed !== null && !(Number.isSafeInteger(lastPlayed) && (lastPlayed as number) >= 0)) {
    return undefined;
  }
  if (keys.includes('upgrading') && !hash(upgrading)) return undefined;
  if (keys.includes('player') && !hash(player)) return undefined;
  const rule = access === 'open' || access === 'password' ? access : undefined;
  if (keys.includes('access') && rule === undefined) return undefined;
  if (keys.includes('telemetry') && telemetry !== 'on') return undefined;
  return {
    name,
    module,
    ...(isOrdinal(ordinal) ? { ordinal } : {}),
    lastPlayed: lastPlayed as number | null,
    ...(hash(upgrading) ? { upgrading } : {}),
    ...(hash(player) ? { player } : {}),
    ...(rule === undefined ? {} : { access: rule }),
    ...(telemetry === 'on' ? { telemetry } : {}),
  };
}

/** Whether Chromium refuses to connect a page to `port`: a world there would start and its page
 *  would never reach it. */
export function chromiumRefusesPort(port: number): boolean {
  return CHROMIUM_RESTRICTED.has(port);
}

export const isDirectory = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

export const present = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** Whether nothing is at `path`. A look that fails for any other reason is not taken for that, so
 *  this is not the negation of `present`. */
const absent = (path: string): boolean => {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
};

/** The directories directly under the worlds' root that a world id names; a link is not one. */
function worldIds(paths: WorldPaths): string[] {
  try {
    return readdirSync(paths.worlds, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && WORLD_ID.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function hostWorld(dir: string): World | undefined {
  try {
    return parseWorld(recordOf(join(dir, 'world.json')) ?? '');
  } catch {
    return undefined;
  }
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every world directory: the directories directly under `paths.worlds` whose name is a world id
 *  (links and files are not listed). One whose `state.json` or `world.json` cannot be read as
 *  such is listed `readable: false`, named by its id, never played. Most recently played first,
 *  then the never-played by name, then by id. */
export function listWorlds(paths: WorldPaths): WorldSummary[] {
  const worlds = worldIds(paths).map((id): WorldSummary => {
    const dir = join(paths.worlds, id);
    const state = parseWorldState(recordOf(join(dir, 'state.json')) ?? '');
    return state === undefined || hostWorld(dir) === undefined
      ? { id, name: id, lastPlayed: null, readable: false }
      : { id, name: state.name, lastPlayed: state.lastPlayed, readable: true };
  });
  return worlds.sort((a, b) => {
    if (a.lastPlayed !== null && b.lastPlayed !== null && a.lastPlayed !== b.lastPlayed) {
      return b.lastPlayed - a.lastPlayed;
    }
    if ((a.lastPlayed === null) !== (b.lastPlayed === null)) return a.lastPlayed === null ? 1 : -1;
    return byText(a.name, b.name) || byText(a.id, b.id);
  });
}

export interface CreateDeps {
  /** A new world's id. */
  randomId(): string;
  /** A whole number from `min` to `max`, both included. */
  randomPort(min: number, max: number): number;
  /** Whether `127.0.0.1:<port>` can be listened on now. */
  portFree(port: number): Promise<boolean>;
  /** A free port for the world's host, none of `except` (./host `freeInternalPort`). */
  internalPort(except: readonly number[]): Promise<number>;
}

/** A world's port is drawn from below every system's range of ports it hands out by itself. */
const PORT_MIN = 20_000;
const PORT_MAX = 32_767;
const PORT_DRAWS = 64;

/** Make `<worlds>/<id>/` (for the user alone, as the two roots are) with `world.json` and
 *  `state.json`; resolves with the id. The port is drawn from 20000 to 32767 and drawn again, 64
 *  times at most, while Chromium refuses it, another listed world has it or it cannot be listened
 *  on now. The port of its host is recorded beside it; two worlds may have the same one. Rejects
 *  with a `WorldRefusal`, leaving no directory, for a refused name, an id that is not a world id
 *  or already exists, or no usable port. */
export async function createWorldDirectory(
  paths: WorldPaths,
  name: string,
  deps: CreateDeps,
): Promise<string> {
  const refused = worldNameRefusal(name);
  if (refused !== undefined) throw new WorldRefusal(refused);
  const id = deps.randomId();
  if (typeof id !== 'string' || !WORLD_ID.test(id)) {
    throw new WorldRefusal('the world could not be given a directory');
  }
  const dir = join(paths.worlds, id);
  if (present(dir)) throw new WorldRefusal('a world with that directory already exists');

  const taken = new Set(worldIds(paths).map((other) => hostWorld(join(paths.worlds, other))?.port));
  let port: number | undefined;
  for (let draw = 0; draw < PORT_DRAWS && port === undefined; draw++) {
    const drawn = deps.randomPort(PORT_MIN, PORT_MAX);
    const usable =
      Number.isInteger(drawn) &&
      drawn >= PORT_MIN &&
      drawn <= PORT_MAX &&
      !chromiumRefusesPort(drawn) &&
      !taken.has(drawn) &&
      (await deps.portFree(drawn));
    if (usable) port = drawn;
  }
  if (port === undefined) throw new WorldRefusal('no free port was found for the world');

  for (const root of [paths.worlds, paths.backups])
    mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    throw new WorldRefusal(`the world's directory could not be made: ${messageOf(error)}`);
  }
  try {
    chmodSync(dir, 0o700);
    const internalPort = await deps.internalPort([port]);
    const world: World = { db: `world-${id}`, port, internalPort };
    writeWholeSync(join(dir, 'world.json'), JSON.stringify(world));
    const state: WorldState = { name: name.trim(), module: null, lastPlayed: null };
    writeWholeSync(join(dir, 'state.json'), JSON.stringify(state));
  } catch (error) {
    // Its own new directory, holding nothing a player made.
    rmSync(dir, { recursive: true, force: true });
    throw new WorldRefusal(`the world's files could not be written: ${messageOf(error)}`);
  }
  return id;
}

/** The real `CreateDeps`. */
export function nodeCreateDeps(): CreateDeps {
  return {
    randomId: () => randomBytes(8).toString('hex'),
    randomPort: (min, max) => randomInt(min, max + 1),
    ...nodePorts,
  };
}

export interface TokenDeps {
  readonly platform: NodeJS.Platform;
  /** Run a command and return what it printed; throws when it fails. */
  run(command: string, args: readonly string[]): string;
}

/** The real `TokenDeps`. */
export function nodeTokenDeps(): TokenDeps {
  return {
    platform: process.platform,
    run: (command, args) =>
      execFileSync(command, [...args], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }),
  };
}

/** A file of a world's directory kept for the user alone. */
export interface KeptFile {
  /** Its name in the directory. */
  readonly name: string;
  /** What a refusal calls it: "the world's <called>". */
  readonly called: string;
  /** What a file that is too large is not: "it is not <a>". */
  readonly a: string;
  /** A larger file is not read. */
  readonly maxBytes: number;
}

const OWNER_TOKEN: KeptFile = {
  name: 'owner-token',
  called: 'owner token',
  a: 'a token',
  maxBytes: 8192,
};
const SID = /S-1-\d+(?:-\d+)+/;

/** A Windows system tool by its full path, so nothing on the search path stands in for it. */
function systemTool(name: string): string {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
  return win32.join(root, 'System32', `${name}.exe`);
}

/** The refusal of a kept file that is there and cannot be used. */
export function keptFileRefusal(file: KeptFile, why: string): WorldRefusal {
  return new WorldRefusal(`the world's ${file.called} cannot be used: ${why}`);
}

/** Write `<dir>/<file.name>` for the user alone, whole or not at all; over an existing one only
 *  with `replace`. The file is closed to others while it is still empty: created 0600 on POSIX
 *  (and refused unless it reads back so); on Windows given an access list of the user's SID alone
 *  before the text is written. The text is in no command's argument and no error's message. */
export function writeForUserAlone(
  dir: string,
  file: KeptFile,
  text: string,
  deps: TokenDeps,
  options: { readonly replace?: boolean } = {},
): void {
  const path = join(dir, file.name);
  if (options.replace !== true && present(path)) {
    throw new WorldRefusal(`this world already has its ${file.called}`);
  }
  const scratch = `${path}.new`;
  rmSync(scratch, { force: true });
  try {
    closeSync(openSync(scratch, 'wx', 0o600));
    if (deps.platform === 'win32') {
      const sid = SID.exec(deps.run(systemTool('whoami'), ['/user', '/fo', 'csv', '/nh']))?.[0];
      if (sid === undefined) throw new Error('no SID');
      deps.run(systemTool('icacls'), [scratch, '/inheritance:r', '/grant:r', `*${sid}:F`]);
    }
    const fd = openSync(scratch, 'r+');
    try {
      if (deps.platform !== 'win32' && (fstatSync(fd).mode & 0o077) !== 0) {
        throw new Error('open to others');
      }
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(scratch, path);
    flushDirectory(dir);
  } catch {
    rmSync(scratch, { force: true });
    throw new WorldRefusal(`the world's ${file.called} could not be kept for this user alone`);
  }
}

/** The text of `<dir>/<file.name>`, or `undefined` when there is no file. Throws a
 *  `WorldRefusal`, never quoting the file, when it is a link or not a regular file, when it is
 *  larger than `file.maxBytes`, or when (POSIX) another user owns it or anyone else may read or
 *  write it. */
export function readForUserAlone(dir: string, file: KeptFile, deps: TokenDeps): string | undefined {
  const path = join(dir, file.name);
  const refuse = (why: string): WorldRefusal => keptFileRefusal(file, why);
  let found: ReturnType<typeof lstatSync>;
  try {
    found = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw refuse('the file cannot be read');
  }
  if (!found.isFile()) throw refuse('it is not a plain file');
  try {
    // Opened without following a link put there since the look above, and without waiting on one.
    const fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size > file.maxBytes) throw refuse(`it is not ${file.a}`);
      if (deps.platform !== 'win32') {
        if (opened.uid !== process.getuid?.()) throw refuse('another user owns the file');
        if ((opened.mode & 0o077) !== 0) {
          throw refuse('other users can read the file; make it readable by you alone (mode 600)');
        }
      }
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    throw error instanceof WorldRefusal ? error : refuse('the file cannot be read');
  }
}

/** Write `<dir>/owner-token` (`writeForUserAlone`). */
export function writeOwnerToken(dir: string, token: string, deps: TokenDeps): void {
  writeForUserAlone(dir, OWNER_TOKEN, token, deps);
}

/** The owner token of the world in `dir`, or `undefined` when there is no file. Throws a
 *  `WorldRefusal`, never quoting the file, when the file cannot be read for the user alone
 *  (`readForUserAlone`) or its text is not a token. */
export function readOwnerToken(dir: string, deps: TokenDeps): string | undefined {
  const token = readForUserAlone(dir, OWNER_TOKEN, deps)?.trim();
  if (token === undefined) return undefined;
  if (!isTokenShaped(token)) throw keptFileRefusal(OWNER_TOKEN, 'it is not a token');
  return token;
}

export interface EmbeddedModule {
  /** The SHA-256 the build recorded for its module: what a world's `module` is compared with. */
  readonly sha256: string;
  /** The build's release ordinal: a world whose `ordinal` is greater was last published by a
   *  later release, and this build does not open it. */
  readonly ordinal: number;
  /** The module's bytes, checked against `sha256`. */
  bytes(): Uint8Array;
}

/** The module beside the built app: `<dir>/module.json` (`{sha256, profile, ordinal}`) and
 *  `<dir>/module.wasm`. Throws a `WorldRefusal` when the build embedded none; `bytes()` throws one
 *  when the file is missing or is not the module the build recorded. */
export function embeddedModule(dir: string): EmbeddedModule {
  let described: unknown;
  try {
    described = JSON.parse(readFileSync(join(dir, 'module.json'), 'utf8'));
  } catch {
    throw new WorldRefusal('this build embeds no module, so it can create and open no world');
  }
  const { sha256, profile, ordinal } =
    typeof described === 'object' && described !== null
      ? (described as Record<string, unknown>)
      : {};
  if (
    typeof sha256 !== 'string' ||
    !HASH.test(sha256) ||
    typeof profile !== 'string' ||
    !isOrdinal(ordinal)
  ) {
    throw new WorldRefusal("this build's record of its module cannot be read");
  }
  return {
    sha256,
    ordinal,
    bytes: () => {
      let bytes: Buffer;
      try {
        bytes = readFileSync(join(dir, 'module.wasm'));
      } catch {
        throw new WorldRefusal("this build's module is missing");
      }
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new WorldRefusal("this build's module is not the one it was built with");
      }
      return bytes;
    },
  };
}

/** Refuse, with a `WorldRefusal`, a build that can host no world: no host binary at `binary`, no
 *  module embedded, or a module that is not the one the build recorded. Asked before a world's
 *  directory is made or anything of a world is started. */
export function assertBuildHosts(binary: string, module: () => EmbeddedModule): void {
  if (!existsSync(binary)) {
    throw new WorldRefusal(`this build has no host to run a world with: ${binary} is missing`);
  }
  module().bytes();
}

/** The mutating file operations of an upgrade, a restore and a removal: each is a point the
 *  process can die at, and what is on disk between any two of them is a state an open repairs or
 *  refuses, never one it opens on part of a world's data. */
export interface WorldFiles {
  /** Copy a tree of regular files and directories to `to` (which must not exist), flushed to
   *  disk; rejects, leaving what it wrote, when it meets a link or any other kind of file. */
  copyTree(from: string, to: string): Promise<void>;
  /** Rename, and flush the directory that now names it. */
  rename(from: string, to: string): Promise<void>;
  /** Remove `path` and everything under it; a link is removed, never followed. Absent is fine. */
  removeTree(path: string): Promise<void>;
  /** Write `path` whole or not at all, on disk before it resolves. */
  writeWhole(path: string, text: string): Promise<void>;
}

async function flushed(path: string): Promise<void> {
  try {
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Windows opens no directory this way.
  }
}

async function copyTree(from: string, to: string): Promise<void> {
  const source = await lstat(from);
  if (!source.isDirectory()) throw new Error(`${from} is not a directory`);
  await mkdir(to, { mode: source.mode & 0o777 });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [inner, copy] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) {
      await copyTree(inner, copy);
    } else if (entry.isFile()) {
      await copyFile(inner, copy, constants.COPYFILE_EXCL);
      const handle = await open(copy, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else {
      // A link could name a file outside the world; a pipe would never finish reading.
      throw new Error(`${inner} is neither a file nor a directory`);
    }
  }
  await flushed(to);
}

/** The real `WorldFiles`. */
export function nodeWorldFiles(): WorldFiles {
  return {
    copyTree: async (from, to) => {
      await copyTree(from, to);
      await flushed(dirname(to));
    },
    rename: async (from, to) => {
      await rename(from, to);
      await flushed(dirname(to));
    },
    removeTree: async (path) => {
      await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    },
    writeWhole: async (path, text) => {
      const scratch = `${path}.tmp`;
      await rm(scratch, { force: true });
      const handle = await open(scratch, 'wx', 0o600);
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(scratch, path);
      await flushed(dirname(path));
    },
  };
}

export interface PrepareDeps {
  readonly files: WorldFiles;
  readonly tokens: TokenDeps;
  /** The module this build embeds; throws a `WorldRefusal` when it embeds none. */
  readonly module: () => EmbeddedModule;
  readonly nowMs: () => number;
  /** An owner session with the host at `host`, which must prove it holds the private half of
   *  `publicKeyPem` (./publish `openOwnerSession`). */
  session(host: Endpoint, publicKeyPem: string): Promise<OwnerSession>;
}

/** The state of the world in `dir`; throws a `WorldRefusal` when it cannot be read. */
export function stateOf(dir: string): WorldState {
  const state = parseWorldState(recordOf(join(dir, 'state.json')) ?? '');
  if (state === undefined) throw new WorldRefusal("this world's state.json cannot be read");
  return state;
}

/** The host's record of the world in `dir` (its database and ports); throws a `WorldRefusal` when
 *  it cannot be read. */
export function hostWorldOf(dir: string): World {
  const world = hostWorld(dir);
  if (world === undefined) throw new WorldRefusal("this world's world.json cannot be read");
  return world;
}

/** The public key of the host of the world in `dir` (PEM); throws a `WorldRefusal` when it cannot
 *  be read. */
export function publicKeyOf(dir: string): string {
  const key = textOf(join(dir, 'keys', 'id_ecdsa.pub'));
  if (key === undefined) throw new WorldRefusal("this world's public key cannot be read");
  return key;
}

/** Why the build of `embedded` does not open a world whose record is `state`: a later release
 *  recorded it. `undefined` when it does: an equal or lower ordinal, or none on record. */
function laterRelease(state: WorldState, embedded: EmbeddedModule): string | undefined {
  if ((state.ordinal ?? 0) <= embedded.ordinal) return undefined;
  return `${CANNOT_OPEN}: it was last played on a newer version of the game. Its saved data was left as it was; update the game to open it`;
}

/** Why the build of `module` does not open the world whose `state.json` is in `dir` (a world's
 *  directory, or a copy of one): a later release recorded it (`laterRelease`). It only reads.
 *  `undefined` also when `state.json` or the build's module record cannot be read: whoever goes
 *  on to use them refuses those. */
export function newerRefusalAt(dir: string, module: () => EmbeddedModule): string | undefined {
  try {
    return laterRelease(stateOf(dir), module());
  } catch (error) {
    if (!(error instanceof WorldRefusal)) throw error;
    return undefined;
  }
}

/** `newerRefusalAt` for the listed world `id`. Asked ahead of an opening, before a port is held, a
 *  host stopped or a file made in the world's directory. */
export function newerRefusal(
  paths: WorldPaths,
  id: string,
  module: () => EmbeddedModule,
): string | undefined {
  return newerRefusalAt(join(paths.worlds, id), module);
}

const writeState = (dir: string, state: WorldState, files: WorldFiles): Promise<void> =>
  files.writeWhole(join(dir, 'state.json'), JSON.stringify(state));

/** A copy of a world's data that could not be read into the world's directory; `message` is the
 *  copy's own failure. */
export class CopyRefusal extends Error {}

/** Make a whole copy of the data at `from` beside `<dir>/data`, as `data.restoring`, in the place
 *  of whatever an earlier try left. The data and the state are not touched. A copy that cannot
 *  be made rejects with a `CopyRefusal` and leaves no part of itself. */
export async function copyBeside(dir: string, from: string, files: WorldFiles): Promise<void> {
  const restoring = join(dir, 'data.restoring');
  await files.removeTree(restoring);
  await files.removeTree(join(dir, 'data.failed'));
  try {
    await files.copyTree(from, restoring);
  } catch (error) {
    await files.removeTree(restoring).catch(() => undefined);
    throw new CopyRefusal(messageOf(error));
  }
}

/** Put the copy `copyBeside` made in the place of `<dir>/data` and record `state`, which is
 *  written only once the copy is in place. */
export async function swapIn(dir: string, state: WorldState, files: WorldFiles): Promise<void> {
  const data = join(dir, 'data');
  const failed = join(dir, 'data.failed');
  if (present(data)) await files.rename(data, failed);
  await files.rename(join(dir, 'data.restoring'), data);
  await writeState(dir, state, files);
  await files.removeTree(failed);
}

/** Put the copy of a world's data at `from` in the place of `<dir>/data` and record `state`:
 *  `copyBeside`, then `swapIn`. Every step is repeatable, because `from` is the source and stays:
 *  cut anywhere, a second call completes it. A copy that cannot be made rejects with a
 *  `CopyRefusal` and leaves the data and the state as they were. */
export async function putBack(
  dir: string,
  from: string,
  state: WorldState,
  files: WorldFiles,
): Promise<void> {
  await copyBeside(dir, from, files);
  await swapIn(dir, state, files);
}

/** The last of the work queued for each world directory. */
const turns = new Map<string, Promise<unknown>>();

/** Run `work` once every earlier `inTurn` of the same `dir` has settled, and settle as it does.
 *  Everything that tells a world who may join, and everything that rewrites its `state.json`
 *  after it opened, runs in a turn: one call at a time, in the order asked. */
export function inTurn<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const before = turns.get(dir) ?? Promise.resolve();
  const mine = before.then(work, work);
  const settled = mine.catch(() => undefined);
  turns.set(dir, settled);
  void settled.then(() => {
    if (turns.get(dir) === settled) turns.delete(dir);
  });
  return mine;
}

/** The rule this process last told the world in each directory. */
const told = new Map<string, AccessRule>();

/** The access rule in force for the world in `dir`: what this process last told it
 *  (`changeRule`), and `open` until then. Every `set_world_access` call writes the rule, so each
 *  names this one, read inside its turn. */
export function ruleInForce(dir: string): AccessRule {
  return told.get(dir) ?? 'open';
}

/** Run `work` with an owner session to the host of the listed world `id`, its database name and
 *  its owner token; the session is closed afterwards. Rejects with a `WorldRefusal` when the
 *  world has no owner token. */
export async function withOwner<T>(
  paths: WorldPaths,
  id: string,
  host: Endpoint,
  deps: PrepareDeps,
  work: (session: OwnerSession, db: string, token: string) => Promise<T>,
): Promise<T> {
  const dir = join(paths.worlds, id);
  const token = readOwnerToken(dir, deps.tokens);
  if (token === undefined) throw new WorldRefusal("this world's owner token is missing");
  const { db } = hostWorldOf(dir);
  const session = await deps.session(host, publicKeyOf(dir));
  try {
    return await work(session, db, token);
  } finally {
    session.close();
  }
}

/** With `session`, tell the world in `dir` that its rule is `rule`, admitting `admit`, and read
 *  the rule back. The record of the rule in force changes before the call: a call that failed
 *  part-way is followed by calls that name the rule the host asked for. */
async function ruleChanged(
  dir: string,
  session: OwnerSession,
  db: string,
  token: string,
  rule: AccessRule,
  admit: readonly string[],
): Promise<void> {
  told.set(dir, rule);
  await session.setAccess(db, token, rule, admit);
  const held = await session.ruleInForce(db, token);
  if (held !== rule) {
    throw new WorldRefusal(`the world did not take the rule: it answers ${held}`);
  }
}

/** Change the access rule of the listed world `id` to `rule`, admitting `admit` in the same
 *  call, in the world's turn. Rejects with a `WorldRefusal` unless the world then answers that
 *  rule. */
export function changeRule(
  paths: WorldPaths,
  id: string,
  host: Endpoint,
  rule: AccessRule,
  admit: readonly string[],
  deps: PrepareDeps,
): Promise<void> {
  const dir = join(paths.worlds, id);
  return inTurn(dir, async () => {
    try {
      await withOwner(paths, id, host, deps, (session, db, token) =>
        ruleChanged(dir, session, db, token, rule, admit),
      );
    } catch (error) {
      throw error instanceof WorldRefusal ? error : new WorldRefusal(messageOf(error));
    }
  });
}

/** The steps `openWorld` runs for the listed world `id`, which bring its data to the module this
 *  build embeds or put it back as it was.
 *
 *  Before the host starts: a world whose `state.json` records a release ordinal greater than this
 *  build's is refused ahead of every step below, with its data, the copy of its data and its
 *  `state.json` as they were: it was published last by a later release, and this build's module
 *  over it would be a downgrade. The shell asks `newerRefusal` before it starts an opening
 *  (./main `openListed`), so this refusal is met only by a record that changed in between. A
 *  world with a lower ordinal, an equal one or none goes on. A world whose `state.json` says an
 *  upgrade did not finish is restored from the copy of its data (every step repeatable, because
 *  the copy is the source and stays), and refused unless the module it is back on is this
 *  build's. A world never published has its half-made data removed, and with no `owner-token` file
 *  its `keys/` too: the host refuses half a pair for good and makes a new one where there is
 *  none, and the owner token is the first thing kept that the keys signed. A token file that is
 *  there keeps the keys, usable or not. A world on another module has its data copied, the copy
 *  replacing the last one only once it is whole; nothing is marked yet, so a shell that dies here
 *  leaves the world as it was.
 *
 *  With the host running: a new world gets its owner token (kept before anything is published),
 *  its database and its content, and is recorded as on this build's module and release ordinal
 *  in one write. A world on another module is marked as upgrading, then published over and its
 *  content loaded, then recorded the same way in the one write that also clears the mark. A
 *  refusal between those two writes leaves the mark, and the next open restores. Last, a world
 *  whose host chose `password` for friends is told `open`: the module's rule is `password` only
 *  from an opening to friends until the world's next start, so the page that loads next always
 *  connects, whatever a shell that died left in force. `abort` closes the session in use, and one
 *  still being opened is closed as soon as it is and sends nothing. */
export function worldSteps(paths: WorldPaths, id: string, deps: PrepareDeps): OpenSteps {
  const { files } = deps;
  const dir = join(paths.worlds, id);
  const data = join(dir, 'data');
  const restoring = join(dir, 'data.restoring');
  const failed = join(dir, 'data.failed');
  const backup = join(paths.backups, id);
  const partial = `${backup}.partial`;
  let session: OwnerSession | undefined;
  let aborted = false;
  // Read once for the whole open: the step with the host must publish the module the step before
  // it prepared for, whatever has become of the files beside the app since.
  let read: EmbeddedModule | undefined;
  const embeddedOnce = (): EmbeddedModule => {
    read ??= deps.module();
    return read;
  };

  const restore = async (state: WorldState): Promise<void> => {
    if (!isDirectory(backup)) {
      throw new WorldRefusal(
        `${CANNOT_OPEN}: its upgrade did not finish and its backup copy is missing; nothing was changed`,
      );
    }
    const { upgrading: _unfinished, ...restored } = state;
    try {
      await putBack(dir, backup, restored, files);
    } catch (error) {
      if (!(error instanceof CopyRefusal)) throw error;
      throw new WorldRefusal(
        `${CANNOT_OPEN}: its upgrade did not finish, and its backup copy could not be put back (${error.message})`,
      );
    }
  };

  const copy = async (): Promise<void> => {
    mkdirSync(paths.backups, { recursive: true, mode: 0o700 });
    await files.removeTree(partial);
    try {
      await files.copyTree(data, partial);
    } catch (error) {
      await files.removeTree(partial).catch(() => undefined);
      throw new WorldRefusal(
        `this world's data could not be copied before its upgrade (${messageOf(error)}); nothing was changed`,
      );
    }
    await files.removeTree(backup);
    await files.rename(partial, backup);
  };

  /** Run `work` with an owner session the opening's `abort` can close; an opening aborted before
   *  the session was there sends nothing. */
  const inSession = async (
    host: Endpoint,
    work: (opened: OwnerSession) => Promise<void>,
  ): Promise<void> => {
    const opened = await deps.session(host, publicKeyOf(dir));
    session = opened;
    try {
      if (aborted) throw new WorldRefusal('the world was closed while it was opening');
      await work(opened);
    } finally {
      session = undefined;
      opened.close();
    }
  };

  /** Bring the world's database to this build's module: create it, or publish over it. */
  const published = async (host: Endpoint): Promise<void> => {
    const state = stateOf(dir);
    const embedded = embeddedOnce();
    if (state.module === embedded.sha256) return;
    const creating = state.module === null;
    const { db } = hostWorldOf(dir);
    const wasm = embedded.bytes();
    // The hash and the ordinal go into the record together, in the one write.
    const recorded = { module: embedded.sha256, ordinal: embedded.ordinal };
    try {
      await inSession(host, async (opened) => {
        if (creating) {
          let token = readOwnerToken(dir, deps.tokens);
          if (token === undefined) {
            token = opened.minted.token;
            writeOwnerToken(dir, token, deps.tokens);
          }
          await opened.createDatabase(db, token, wasm);
          await opened.syncContent(db, token);
          await writeState(dir, { ...state, ...recorded }, files);
        } else {
          const token = readOwnerToken(dir, deps.tokens);
          if (token === undefined) {
            throw new WorldRefusal(`${CANNOT_OPEN}: its owner token is missing`);
          }
          await writeState(dir, { ...state, upgrading: embedded.sha256 }, files);
          await opened.upgradeDatabase(db, token, wasm);
          await opened.syncContent(db, token);
          await writeState(dir, { ...state, ...recorded }, files);
        }
      });
    } catch (error) {
      if (!(error instanceof PublishRefusal)) throw error;
      throw new WorldRefusal(
        creating
          ? `the world could not be created: ${error.message}`
          : `${CANNOT_OPEN}: ${error.message}`,
      );
    }
  };

  return {
    beforeHost: async () => {
      const state = stateOf(dir);
      hostWorldOf(dir);
      const embedded = embeddedOnce();
      // First of all: nothing of a world from a later release is put back, removed or copied.
      const newer = laterRelease(state, embedded);
      if (newer !== undefined) throw new WorldRefusal(newer);
      if (state.upgrading !== undefined) {
        await restore(state);
        if (state.module !== embedded.sha256) {
          throw new WorldRefusal(
            `${CANNOT_OPEN}: its upgrade did not finish. The world is as it was before the upgrade`,
          );
        }
        return;
      }
      for (const leftover of [restoring, failed]) {
        if (present(leftover)) await files.removeTree(leftover);
      }
      if (state.module === null) {
        if (present(data)) await files.removeTree(data);
        if (absent(join(dir, OWNER_TOKEN.name))) await files.removeTree(join(dir, 'keys'));
        return;
      }
      if (!isDirectory(data)) throw new WorldRefusal("this world's saved data is missing");
      if (state.module !== embedded.sha256) await copy();
    },
    withHost: async (host) => {
      await published(host);
      if (stateOf(dir).access !== 'password') return;
      const token = readOwnerToken(dir, deps.tokens);
      if (token === undefined) throw new WorldRefusal(`${CANNOT_OPEN}: its owner token is missing`);
      const { db } = hostWorldOf(dir);
      try {
        await inTurn(dir, () =>
          inSession(host, (opened) => ruleChanged(dir, opened, db, token, 'open', [])),
        );
      } catch (error) {
        if (!(error instanceof PublishRefusal)) throw error;
        throw new WorldRefusal(`${CANNOT_OPEN}: ${error.message}`);
      }
    },
    abort: () => {
      aborted = true;
      session?.close();
    },
  };
}

/** Record in `state.json` that the listed world `id` was opened at `now`, in the world's turn. */
export function touchPlayed(
  paths: WorldPaths,
  id: string,
  now: number,
  files: WorldFiles,
): Promise<void> {
  const dir = join(paths.worlds, id);
  return inTurn(dir, () => writeState(dir, { ...stateOf(dir), lastPlayed: now }, files));
}

/** Record in `state.json` who the host lets join the listed world `id`, in the world's turn. */
export function recordAccess(
  paths: WorldPaths,
  id: string,
  access: AccessRule,
  files: WorldFiles,
): Promise<void> {
  const dir = join(paths.worlds, id);
  return inTurn(dir, () => writeState(dir, { ...stateOf(dir), access }, files));
}

/** Record in `state.json` whether the listed world `id` sends telemetry, in the world's turn:
 *  `on` writes the setting, off takes it out, and every other field stays as it is read there. */
export function recordTelemetry(
  paths: WorldPaths,
  id: string,
  on: boolean,
  files: WorldFiles,
): Promise<void> {
  const dir = join(paths.worlds, id);
  return inTurn(dir, () => {
    const { telemetry: _stored, ...rest } = stateOf(dir);
    return writeState(dir, on ? { ...rest, telemetry: 'on' } : rest, files);
  });
}

/** How many of a page's stored strings are looked at for the player's token. */
const CANDIDATES_MAX = 16;

/** Admit the shell's own player: the first of `candidates` (strings; anything else is skipped,
 *  and only the first 16 are read) that is a token signed by this world's key. A page proves an
 *  identity is the one it plays as by holding that token; nothing else it says is believed.
 *  Resolves with the identity once `state.json` records it as `player` (when it already does,
 *  nothing is sent), or with `undefined` when no candidate is such a token. The call and the
 *  record run in the world's turn, and the call names the rule in force then. */
export async function admitPlayer(
  paths: WorldPaths,
  id: string,
  host: Endpoint,
  candidates: readonly unknown[],
  deps: PrepareDeps,
): Promise<string | undefined> {
  const dir = join(paths.worlds, id);
  const key = publicKeyOf(dir);
  let identity: string | undefined;
  for (const candidate of candidates.slice(0, CANDIDATES_MAX)) {
    identity = typeof candidate === 'string' ? tokenIdentity(candidate, key) : undefined;
    if (identity !== undefined) break;
  }
  if (identity === undefined) return undefined;
  const player = identity;
  return inTurn(dir, async () => {
    if (stateOf(dir).player === player) return player;
    await withOwner(paths, id, host, deps, (session, db, token) =>
      session.setAccess(db, token, ruleInForce(dir), [player]),
    );
    await writeState(dir, { ...stateOf(dir), player }, deps.files);
    return player;
  });
}

/** Tell the listed world `id` its names, as its owner: the name its certificate gives it,
 *  `spki:<fingerprint>/<db>` (the name a ticket or a binding made out to this world carries), then
 *  each name in `more`. The call replaces the world's whole set of names, so it is sent once for a
 *  set: `<world>/tls/named` records what the world was last told, the fingerprint and then each
 *  further name on a line of its own, and nothing is sent while it holds this set.
 *
 *  When the set or the record holds a further name, the record is removed before the call: were
 *  the world to take the set and the record never be written, the record would name a set the
 *  world does not have, and a later call for that set would find nothing to send. With no record
 *  every later call sends its set. Rejects, recording nothing, without the owner token or when
 *  the host refuses. */
export async function nameWorld(
  paths: WorldPaths,
  id: string,
  host: Endpoint,
  fingerprint: string,
  deps: PrepareDeps,
  more: readonly string[] = [],
): Promise<void> {
  const dir = join(paths.worlds, id);
  const named = join(dir, 'tls', 'named');
  const told = [fingerprint, ...more].join('\n');
  const recorded = recordOf(named);
  if (recorded === told) return;
  const token = readOwnerToken(dir, deps.tokens);
  if (token === undefined) throw new WorldRefusal("this world's owner token is missing");
  const { db } = hostWorldOf(dir);
  const session = await deps.session(host, publicKeyOf(dir));
  try {
    if (more.length > 0 || recorded?.includes('\n') === true) {
      await deps.files.removeTree(named);
    }
    await session.nameWorld(db, token, [`spki:${fingerprint}/${db}`, ...more]);
  } finally {
    session.close();
  }
  await deps.files.writeWhole(named, told);
}

/** Remove the world `id`: the copies of its data first, its directory last, so a removal cut
 *  short leaves a world the list still shows. The whole copy is renamed to the unfinished copy's
 *  name before any of it is removed, so a directory under the whole copy's name is always whole:
 *  a restore never reads one a removal was cut short in. Rejects with a `WorldRefusal`, removing
 *  nothing, unless `id` is a world id and `<worlds>/<id>` is a real directory directly under the
 *  worlds' root; a link at any of the three paths is removed, never followed. */
export async function removeWorld(paths: WorldPaths, id: string, files: WorldFiles): Promise<void> {
  if (typeof id !== 'string' || !WORLD_ID.test(id)) throw new WorldRefusal('no such world');
  const dir = join(paths.worlds, id);
  let real: boolean;
  try {
    real =
      lstatSync(dir).isDirectory() && realpathSync(dir) === join(realpathSync(paths.worlds), id);
  } catch {
    real = false;
  }
  if (!real) throw new WorldRefusal('no such world');
  const backup = join(paths.backups, id);
  const going = `${backup}.partial`;
  await files.removeTree(going);
  if (present(backup)) {
    await files.rename(backup, going);
    await files.removeTree(going);
  }
  // First, so a removal cut short inside the directory leaves a world the list shows as one it
  // cannot read, which opens for nobody and can be removed again.
  await files.removeTree(join(dir, 'state.json'));
  await files.removeTree(dir);
}
