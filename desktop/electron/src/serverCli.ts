// The standalone server command: its arguments, its two questions, its signals and its exit
// codes, around ./server with the real dependencies. It imports nothing of a desktop shell's
// windows, so it runs under plain Node from the server package (docs/hosting.md).
//
// A world's password never comes from an argument or the environment: it is asked for, unseen on
// a terminal, or read as a line of input. No answer to a question is printed back, and of a
// failure only its message is.
//
// A start that ends by a signal it can catch, a line it cannot write or a fault of its own stops
// the world's host before the command exits. A host left by a kill that cannot be caught is
// stopped by the next command on its world (./host `takeWorld`).
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createCertifier, nodeAcmeDeps, order } from './acme';
import { listBundleFiles } from './bundleFiles';
import { passwordHasher } from './core';
import { messageOf, nodeHostDeps, WorldRefusal } from './host';
import { gameOrigin } from './hostGate';
import { lanAddresses } from './openToFriends';
import { nodeConnect, openOwnerSession } from './publish';
import {
  backup,
  createWorld,
  restore,
  type ServeOptions,
  type ServerDeps,
  StopRefusal,
  serve,
} from './server';
import { readCertificateFile } from './worldCert';
import { embeddedModule, nodeCreateDeps, nodeTokenDeps, nodeWorldFiles } from './worlds';

export type Command =
  | { readonly kind: 'create'; readonly dir?: string; readonly name: string }
  | {
      readonly kind: 'start';
      readonly dir?: string;
      readonly id: string;
      readonly options: ServeOptions;
    }
  | { readonly kind: 'backup'; readonly dir?: string; readonly id: string; readonly to: string }
  | { readonly kind: 'restore'; readonly dir?: string; readonly id: string; readonly from: string };

const NAME = 'monster-realm-server';

/** How the command is used: every command and option, and no value anyone typed. */
export const USAGE = `usage: ${NAME} [--dir <directory>] <command>

  create <name>               make a new world and print its id
  start <id>                  serve a world to friends until told to stop
      --address <ipv4>        the address of this computer to listen on
      --name <host[:port]>    the name friends dial, when it is not that address
      --cert <file> --key <file>
                              a certificate and its key, served in place of the world's own
      --domain <name>         a domain name that reaches this computer: a certificate for it is
                              obtained from a certificate authority, served and renewed
      --public-address <ipv4> this computer's public address, when it has no domain name: a
                              certificate for it is obtained, served and renewed the same way
      --acme-directory <url>  that authority's ACME directory (default: Let's Encrypt's)
      --challenge-port <port> where the authority's check of port 80 arrives here (default: 80)
      --access open|password  who may join; asked when it was never chosen
      --new-password          ask for a new password for the world
  backup <id> <directory>     copy a stopped world's data to a new directory
  restore <id> <directory>    put a backup's data in the place of the world's

  --dir <directory>           where the worlds are kept (default: ~/.monster-realm-server)

The world's password is asked for, or read as the next line of input. No option and no
environment variable takes it.`;

/** Each option: whether it takes a value, and whether only `start` takes it. */
const OPTIONS: ReadonlyMap<string, { readonly value: boolean; readonly start: boolean }> = new Map([
  ['dir', { value: true, start: false }],
  ['address', { value: true, start: true }],
  ['name', { value: true, start: true }],
  ['cert', { value: true, start: true }],
  ['key', { value: true, start: true }],
  ['domain', { value: true, start: true }],
  ['public-address', { value: true, start: true }],
  ['acme-directory', { value: true, start: true }],
  ['challenge-port', { value: true, start: true }],
  ['access', { value: true, start: true }],
  ['new-password', { value: false, start: true }],
]);

/** The command `argv` (the arguments after the script's name) asks for, or `undefined` when it
 *  asks for none of them: no or an unknown command, an unknown option, one given twice, one with
 *  no value or an empty one, an option of `start` on another command, or the wrong number of
 *  words. Never throws. */
export function parseCommand(argv: readonly string[]): Command | undefined {
  const given = new Map<string, string | true>();
  const words: string[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const word = argv[at];
    if (typeof word !== 'string') return undefined;
    if (!word.startsWith('--')) {
      if (word === '') return undefined;
      words.push(word);
      continue;
    }
    const equals = word.indexOf('=');
    const name = word.slice(2, equals === -1 ? undefined : equals);
    const option = OPTIONS.get(name);
    if (option === undefined || given.has(name)) return undefined;
    if (!option.value) {
      if (equals !== -1) return undefined;
      given.set(name, true);
      continue;
    }
    if (equals === -1) at += 1;
    const value = equals === -1 ? argv[at] : word.slice(equals + 1);
    if (typeof value !== 'string' || value === '') return undefined;
    given.set(name, value);
  }

  const [kind, ...rest] = words;
  const startOnly = [...given.keys()].some((name) => OPTIONS.get(name)?.start === true);
  if (kind !== 'start' && startOnly) return undefined;
  const text = (name: string): string | undefined => {
    const value = given.get(name);
    return typeof value === 'string' ? value : undefined;
  };
  const dir = text('dir');
  const at = dir === undefined ? {} : { dir };
  switch (kind) {
    case 'create':
      return rest.length === 1 ? { kind, ...at, name: rest[0] } : undefined;
    case 'start': {
      if (rest.length !== 1) return undefined;
      const [address, name, cert, key, access] = ['address', 'name', 'cert', 'key', 'access'].map(
        text,
      );
      const [domain, publicAddress, acmeDirectory, challengePort] = [
        'domain',
        'public-address',
        'acme-directory',
        'challenge-port',
      ].map(text);
      const options: ServeOptions = {
        ...(address === undefined ? {} : { address }),
        ...(name === undefined ? {} : { name }),
        ...(cert === undefined ? {} : { cert }),
        ...(key === undefined ? {} : { key }),
        ...(domain === undefined ? {} : { domain }),
        ...(publicAddress === undefined ? {} : { publicAddress }),
        ...(acmeDirectory === undefined ? {} : { acmeDirectory }),
        ...(challengePort === undefined ? {} : { challengePort }),
        ...(access === undefined ? {} : { access }),
        ...(given.has('new-password') ? { newPassword: true } : {}),
      };
      return { kind, ...at, id: rest[0], options };
    }
    case 'backup':
      return rest.length === 2 ? { kind, ...at, id: rest[0], to: rest[1] } : undefined;
    case 'restore':
      return rest.length === 2 ? { kind, ...at, id: rest[0], from: rest[1] } : undefined;
    default:
      return undefined;
  }
}

export interface Asker {
  /** Ask who may join; `undefined` when the input has ended. */
  access(): Promise<string | undefined>;
  /** Ask for the password; `undefined` when the input has ended. */
  password(): Promise<string | undefined>;
  /** Stop reading the input. Safe to call more than once. */
  close(): void;
}

/** A terminal's keys while a line is typed unseen. */
const INTERRUPT = '\u0003';
const END_OF_INPUT = '\u0004';
const ESCAPE = '\u001b';
const ERASE = new Set(['\u007f', '\b']);
const ERASE_WORD = '\u0017';
const ERASE_LINE = '\u0015';

/** The command's two questions over one reader of `input`, the prompts written to `output`.
 *  Nothing is read before the first question, so a command that asks nothing leaves its input
 *  alone. Input that is not a terminal is read a line at a time, in order, and a line that
 *  arrived before its question is kept for it. On a terminal the password is typed unseen;
 *  `interrupted` is called for the interrupt key typed there, the terminal put back first. An
 *  answer is never written to `output`. */
export function asker(
  input: Readable,
  output: Writable,
  interrupted: () => void = () => undefined,
): Asker {
  const terminal = input as Readable & { isTTY?: boolean; setRawMode?(raw: boolean): unknown };
  const decoder = new StringDecoder('utf8');
  const lines: string[] = [];
  let typed = '';
  let reading = false;
  let over = false;
  /** Whether the keys of a terminal arrive one by one, unshown. */
  let unseen = false;
  /** Where in a key's escape sequence the keys are; a sequence is no part of an answer. */
  let sequence: 'none' | 'escape' | 'opened' | 'parameters' | 'one more' = 'none';
  let waiting: ((line: string | undefined) => void) | undefined;

  const hand = (): void => {
    if (waiting === undefined) return;
    if (lines.length === 0 && !over) return;
    const tell = waiting;
    waiting = undefined;
    tell(lines.shift());
  };
  const lineDone = (): void => {
    lines.push(typed.endsWith('\r') ? typed.slice(0, -1) : typed);
    typed = '';
    hand();
  };
  const seen = (unshown: boolean): void => {
    unseen = unshown;
    sequence = 'none';
    if (terminal.isTTY === true) terminal.setRawMode?.(unshown);
  };
  const ended = (): void => {
    if (over) return;
    over = true;
    typed += decoder.end();
    if (typed !== '') lineDone();
    hand();
  };
  /** Whether `char` belongs to the sequence a key began. Escape by itself begins none: the key
   *  after it is its own, and so is any control key, the erase key among them. */
  const ofSequence = (char: string): boolean => {
    const was = sequence;
    sequence = 'none';
    if (was === 'none' || char < ' ' || char === '\u007f') return false;
    if (was === 'escape') {
      if (char === '[') sequence = 'opened';
      else if (char === 'O') sequence = 'one more';
      return sequence !== 'none';
    }
    if (was === 'one more') return true;
    // After `[` a sequence runs to its first byte from `@` to `~`. A second `[` at once is a
    // console's function key, which sends one byte more.
    if (was === 'opened' && char === '[') sequence = 'one more';
    else if (char < '@' || char > '~') sequence = 'parameters';
    return true;
  };
  const key = (char: string): void => {
    if (ofSequence(char)) return;
    if (char === ESCAPE) sequence = 'escape';
    else if (char === INTERRUPT) {
      seen(false);
      interrupted();
    } else if (char === END_OF_INPUT) ended();
    else if (ERASE.has(char)) typed = [...typed].slice(0, -1).join('');
    else if (char === ERASE_WORD) typed = typed.replace(/\S*\s*$/u, '');
    else if (char === ERASE_LINE) typed = '';
    else if (char === '\r' || char === '\n') lineDone();
    else if (char >= ' ') typed += char;
  };
  const onData = (chunk: Buffer | string): void => {
    for (const char of typeof chunk === 'string' ? chunk : decoder.write(chunk)) {
      if (over) return;
      if (unseen) key(char);
      else if (char === '\n') lineDone();
      else typed += char;
    }
  };
  const stop = (): void => {
    input.off('data', onData);
    input.off('end', ended);
    input.off('error', ended);
    input.pause();
  };
  const next = (): Promise<string | undefined> => {
    if (!reading && !over) {
      reading = true;
      input.on('data', onData);
      input.once('end', ended);
      input.once('error', ended);
      input.resume();
    }
    return new Promise((resolve) => {
      waiting = resolve;
      hand();
    });
  };

  return {
    access: () => {
      output.write('Who may join this world, Open or Password? ');
      return next();
    },
    password: async () => {
      output.write("The world's password (8 to 128 characters; it is not shown): ");
      const unshown = terminal.isTTY === true && typeof terminal.setRawMode === 'function';
      if (unshown) seen(true);
      try {
        return await next();
      } finally {
        if (unshown) {
          seen(false);
          output.write('\n');
        }
      }
    },
    close: () => {
      if (over) return;
      if (unseen) seen(false);
      over = true;
      stop();
      hand();
    },
  };
}

/** Where the package keeps what the command runs with, beside its own file: the module, the
 *  host and the page a browser joiner is served. */
function packaged(here: string): {
  readonly binary: string;
  readonly module: string;
  readonly page: string;
} {
  const host =
    process.platform === 'win32' ? 'spacetimedb-standalone.exe' : 'spacetimedb-standalone';
  return {
    binary: join(here, 'host', host),
    module: join(here, 'module'),
    page: join(here, 'page'),
  };
}

function realDeps(command: Command, here: string, ask: Asker): ServerDeps {
  const root = command.dir ?? join(homedir(), '.monster-realm-server');
  const { binary, module, page } = packaged(here);
  let pageFiles: readonly string[] = [];
  if (command.kind === 'start') {
    try {
      pageFiles = listBundleFiles(page);
    } catch (error) {
      throw new WorldRefusal(`this build has no page to serve friends: ${messageOf(error)}`);
    }
  }
  const hasher = passwordHasher();
  const files = nodeWorldFiles();
  const tokens = nodeTokenDeps();
  const say = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const warn = (line: string): void => {
    process.stderr.write(`${NAME}: ${line}\n`);
  };
  const acme = nodeAcmeDeps();
  const { timer } = acme;
  return {
    paths: { worlds: join(root, 'worlds'), backups: join(root, 'world-backups') },
    binary,
    origin: gameOrigin(),
    // A terminal's interrupt reaches this command alone, which then stops the host itself.
    host: nodeHostDeps({ detached: process.platform !== 'win32' }),
    prepare: {
      files,
      tokens,
      module: () => embeddedModule(module),
      nowMs: () => Date.now(),
      session: (host, publicKeyPem) =>
        openOwnerSession(nodeConnect(), host, publicKeyPem, () => Date.now()),
    },
    create: nodeCreateDeps(),
    hash: (password, salt) => hasher.hash(password, salt),
    salt: () => randomBytes(16),
    nowMs: () => performance.now(),
    page: { dir: page, files: pageFiles },
    addresses: () => lanAddresses(),
    read: readCertificateFile,
    certifier: (request) =>
      createCertifier(
        {
          order: (asked) => order(acme, asked),
          tokens,
          files,
          nowMs: () => Date.now(),
          timer,
          say,
          warn,
        },
        request,
      ),
    askAccess: () => ask.access(),
    askPassword: () => ask.password(),
    say,
    warn,
    timer,
  };
}

/** A start in flight, for what ends it from outside. */
interface Running {
  /** Stop as a signal asks: the command then says the world stopped and exits with 0. */
  asked(): void;
  /** The command is failing: stop the world's host at once, and say nothing of the stop.
   *  Resolves once nothing of the serving is left. */
  failed(): Promise<void>;
}

/** Do `command` and resolve with the exit code; rejects with why it was refused. `started` is
 *  told of a start as soon as there is a host it may have to stop. */
async function done(
  command: Command,
  here: string,
  started: (running: Running) => void,
): Promise<number> {
  let stop: () => void = () => undefined;
  const ask = asker(process.stdin, process.stderr, () => stop());
  const deps = realDeps(command, here, ask);
  switch (command.kind) {
    case 'create':
      deps.say(`created world ${await createWorld(deps, command.name)}`);
      return 0;
    case 'backup':
      await backup(deps, command.id, command.to);
      deps.say(`backed up world ${command.id} to ${command.to}`);
      return 0;
    case 'restore':
      await restore(deps, command.id, command.from);
      deps.say(`restored world ${command.id} from ${command.from}`);
      return 0;
    case 'start': {
      const serving = serve(deps, command.id, command.options);
      let asked = false;
      stop = () => {
        asked = true;
        ask.close();
        void serving.stop();
      };
      let failed = false;
      started({
        asked: stop,
        failed: () => {
          failed = true;
          ask.close();
          return serving.abort();
        },
      });
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
        process.on(signal, stop);
      }
      const refused = await serving.opened.then(
        () => undefined,
        (error: unknown) => ({ error }),
      );
      ask.close();
      await serving.ended;
      // A step that failed by itself is said, whatever asked for a stop meanwhile.
      if (asked && !failed && (refused === undefined || refused.error instanceof StopRefusal)) {
        deps.say(`world ${command.id} stopped`);
        return 0;
      }
      if (refused !== undefined) throw refused.error;
      throw new WorldRefusal("the world's host stopped");
    }
  }
}

/** How long a fault waits for the world's host to stop. A host that outlives it keeps its
 *  record, and the next command on the world stops it (./host `takeWorld`). */
const FAULT_STOP_MS = 30_000;

/** Exit with `code` once what was written to both outputs has been taken, or refused. */
function exit(code: number): void {
  process.exitCode = code;
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code));
  });
}

/** The command: parse `argv`, do it with the real dependencies, exit the process. 0: done, or
 *  stopped as asked. 1: refused, with the reason on the error output. 64: arguments that ask for
 *  no command, with how the command is used. */
export function run(argv: readonly string[] = process.argv.slice(2)): void {
  let running: Running | undefined;
  let failing = false;
  // A fault says its message and nothing else: no stack, and no value that was typed. The
  // world's host is stopped at once, before the exit, and the stop is not said.
  const refused = (error: unknown): void => {
    if (failing) return;
    failing = true;
    process.stderr.write(`${NAME}: ${messageOf(error)}\n`);
    const leave = (): void => exit(1);
    const late = setTimeout(leave, FAULT_STOP_MS);
    void (running?.failed() ?? Promise.resolve()).then(() => {
      clearTimeout(late);
      leave();
    });
  };
  process.on('uncaughtException', refused);
  process.on('unhandledRejection', refused);
  // A line that cannot be written (a terminal that closed, a pipe's reader that left) is a stop
  // asked for; a command that serves nothing finishes its work unsaid.
  for (const output of [process.stdout, process.stderr]) {
    output.on('error', () => running?.asked());
  }
  const command = parseCommand(argv);
  if (command === undefined) {
    process.stderr.write(`${USAGE}\n`);
    exit(64);
    return;
  }
  done(command, __dirname, (started) => {
    running = started;
  }).then((code) => {
    if (!failing) exit(code);
  }, refused);
}
