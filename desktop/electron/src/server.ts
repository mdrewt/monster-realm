// A world served with no shell: what the standalone command does, every effect given to it.
//
// It adds no rule of its own. A start runs the shell's steps in the shell's order (./main
// `openListed`): the newer-build refusal ahead of everything, then the opening that takes the
// world's port, makes its certificate, brings its data to this build's module and starts its host
// (./host, ./worldCert, ./worlds), and only then the opening to friends (./openToFriends), behind
// the same gate and the same door. What is the command's own is what a shell asks in a window:
// who may join and the world's password are asked before anything starts, and a stop waits for a
// publish in flight, so a world that was told to stop is one the next start opens.
//
// A backup is the world's data and its two records and none of its credentials; a restore puts
// that data back into a directory that holds the credentials (docs/hosting.md).
import { mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { worldNameFor } from '../../../client/src/net/worldTicket';
import type { FriendsStatus } from '../../launcher/src/bridge';
import {
  addressRefusal,
  type Certified,
  type Certifier,
  type CertifierHooks,
  type CertifyRequest,
  domainRefusal,
  type Identifier,
  LETS_ENCRYPT,
  NOT_A_DOMAIN,
} from './acme';
import {
  type HostDeps,
  messageOf,
  type OpeningWorld,
  type OpenSteps,
  openWorld,
  parseWorld,
  takeWorld,
  WorldRefusal,
} from './host';
import {
  type BeyondListener,
  type Endpoint,
  type Gate,
  type HostGate,
  isAuthority,
} from './hostGate';
import { createFriends, type Friends, passwordKept, requestRefusal } from './openToFriends';
import { tokenIdentity } from './publish';
import { givenCertificate, nameByCertificate, withWorldCert } from './worldCert';
import { type HashPassword, passwordRefusal } from './worldDoor';
import {
  type AccessRule,
  assertBuildHosts,
  CopyRefusal,
  type CreateDeps,
  copyBeside,
  createWorldDirectory,
  hostWorldOf,
  isDirectory,
  LISTED_OPEN_LIMIT_MS,
  newerRefusal,
  newerRefusalAt,
  type PrepareDeps,
  parseWorldState,
  present,
  publicKeyOf,
  readOwnerToken,
  recordOf,
  stateOf,
  swapIn,
  touchPlayed,
  WORLD_ID,
  type WorldPaths,
  type WorldState,
  worldSteps,
} from './worlds';

export interface ServerDeps {
  readonly paths: WorldPaths;
  /** The host binary of this build. */
  readonly binary: string;
  /** The game page's origin under a desktop shell (./hostGate `gameOrigin`): the gate's. */
  readonly origin: string;
  /** Its `startGate` gives the gate that also listens beyond loopback (./hostGate `startGate`). */
  readonly host: HostDeps;
  /** `prepare.nowMs` is the wall clock: the time a world was last served, a certificate's dates. */
  readonly prepare: PrepareDeps;
  readonly create: CreateDeps;
  readonly hash: HashPassword;
  /** 16 bytes no one could guess. */
  salt(): Uint8Array;
  /** A clock that never goes back (the door's). */
  nowMs(): number;
  /** The client bundle a browser joiner is served. */
  readonly page: { readonly dir: string; readonly files: readonly string[] };
  /** This computer's addresses a friend could reach (./openToFriends `lanAddresses`). */
  addresses(): string[];
  /** The text of a certificate or key file; throws when it cannot be read (./worldCert
   *  `readCertificateFile`). */
  read(path: string): string;
  /** A certifier for one domain name or public address of one world (./acme `createCertifier`
   *  over the real transport). */
  certifier(request: CertifyRequest): Certifier;
  /** Ask the host who may join. Resolves with what they answered, or `undefined` when there is
   *  nobody to ask (no terminal and no input left). */
  askAccess(): Promise<string | undefined>;
  /** Ask the host for the world's password, unseen. `undefined` as above. */
  askPassword(): Promise<string | undefined>;
  /** One line for the host, on the command's output. */
  say(line: string): void;
  /** One line of warning, on the command's error output. */
  warn(line: string): void;
  /** Run `run` after `ms` unless the returned function is called first. */
  timer(ms: number, run: () => void): () => void;
}

export interface ServeOptions {
  /** The address to listen on; with none, this computer's only address. */
  readonly address?: string;
  /** The name friends dial, `host` or `host:port`, when it is not that address. */
  readonly name?: string;
  /** Paths of the host's own certificate and key: both or neither. */
  readonly cert?: string;
  readonly key?: string;
  /** The domain name to certify over ACME and serve the world under, as typed. */
  readonly domain?: string;
  /** This computer's public IPv4 address to certify over ACME and serve the world under, as
   *  typed. */
  readonly publicAddress?: string;
  /** The certificate authority's ACME directory, as typed; with none, `LETS_ENCRYPT`. */
  readonly acmeDirectory?: string;
  /** The port of this computer where the authority's challenge is answered, as typed; with
   *  none, 80. */
  readonly challengePort?: string;
  /** Who may join, as typed. */
  readonly access?: string;
  /** Ask for a new password even when one is kept. */
  readonly newPassword?: boolean;
}

export interface Served {
  readonly address: string;
  readonly port: number;
  /** The invite, as printed. */
  readonly invite: string;
  /** The fingerprint in the invite, when it has one. */
  readonly fingerprint?: string;
}

export interface Serving {
  /** Resolves once the world is open to friends. Rejects with a `WorldRefusal` (message for the
   *  host) when it does not open, a `StopRefusal` when `stop` ended the opening and no step of it
   *  failed; by then nothing listens and the host this call started has stopped. */
  readonly opened: Promise<Served>;
  /** Resolves once nothing of this serving is left: no listener beyond loopback, the gate
   *  closed, the host stopped (or it outlived both signals and keeps its record). Never rejects. */
  readonly ended: Promise<void>;
  /** Stop: close the world to friends, then the gate and the host. During an opening it ends the
   *  opening, except that a publish in flight (the step with the host: a creation, an upgrade)
   *  is waited for first. Safe to call more than once; resolves when `ended` does. */
  stop(): Promise<void>;
  /** Stop at once, for a command that is failing: as `stop`, but a publish in flight is cut, not
   *  waited for (the next start undoes an upgrade cut this way). Safe to call more than once,
   *  and after `stop`; resolves when `ended` does. */
  abort(): Promise<void>;
}

/** Why an opening ended, when `stop` ended it and nothing of it failed. */
export class StopRefusal extends WorldRefusal {}

const NO_WORLD = 'no such world';
const STOPPED = 'the world was closed while it was opening';
/** How long after a world could not be told its names it is told again, with no certifier to do
 *  it: within a minute, with room for a timer that fires late. */
const TELL_AGAIN_MS = 30_000;

/** The directory of world `id`; throws a `WorldRefusal` for anything that is not a world's id,
 *  so no argument names a path outside the worlds. */
function worldDir(paths: WorldPaths, id: string): string {
  if (typeof id !== 'string' || !WORLD_ID.test(id)) throw new WorldRefusal(NO_WORLD);
  return join(paths.worlds, id);
}

/** Make the directory of a new world named `name` and resolve with its id. Refused, with no
 *  directory made, by a build that can host none. No host is started: the world's first start
 *  creates its database. */
export async function createWorld(deps: ServerDeps, name: string): Promise<string> {
  assertBuildHosts(deps.binary, deps.prepare.module);
  return createWorldDirectory(deps.paths, name, deps.create);
}

/** The authority friends dial for `name` (`host` or `host:port`), as a browser writes it: the
 *  world's port when `name` has none, and a `:443` left out. Throws a `WorldRefusal` for a name
 *  that is not one. */
function dialledName(name: string, port: () => number): string {
  const ported = /:[0-9]+$/.test(name);
  const bare = name.endsWith(':443') ? name.slice(0, -':443'.length) : name;
  if (!isAuthority(bare)) {
    throw new WorldRefusal(
      '--name takes the name friends dial, as host or host:port, in lower case',
    );
  }
  return ported ? bare : `${bare}:${port()}`;
}

/** The address to listen on: the one given, or this computer's only one. */
function listenAddress(given: string | undefined, addresses: readonly string[]): string {
  if (given === undefined) {
    if (addresses.length === 0) {
      throw new WorldRefusal('this computer has no address a friend could reach');
    }
    if (addresses.length > 1) {
      throw new WorldRefusal(
        `this computer has several addresses; choose one with --address: ${addresses.join(', ')}`,
      );
    }
    return addresses[0];
  }
  const refusal = requestRefusal({ access: 'open', address: given }, addresses);
  if (refusal !== undefined) throw new WorldRefusal(refusal);
  return given;
}

/** The gate as one that listens beyond loopback, which the real `startGate` gives. */
function beyondOf(gate: Gate): Pick<HostGate, 'listenBeyond'> {
  if (typeof (gate as Partial<HostGate>).listenBeyond !== 'function') {
    throw new WorldRefusal('this gate cannot listen beyond loopback');
  }
  return gate as HostGate;
}

/** What `--domain` or `--public-address` asks for: a certificate from an authority. */
interface CertifyAsked {
  /** What the certificate is for: the domain, or the address. */
  readonly identifier: Identifier;
  /** The authority's ACME directory. */
  readonly directory: string;
  /** Where the authority's challenge is answered. */
  readonly challengePort: number;
  /** The authority friends dial: the domain or the address, with the port unless it is 443. */
  readonly dialled: string;
  /** The world's name under the certificate: `dns:<domain>:<port>/<db>` or
   *  `ip:<address>:<port>/<db>`. */
  readonly listed: string;
}

/** The longest name `set_world_names` is sent (./publish). */
const WORLD_NAME_MAX = 256;

/** What `options` ask an authority to certify for the world in `dir`, a domain or a public
 *  address; `undefined` when they name neither. Throws a `WorldRefusal`, having read the world's
 *  `world.json` and nothing else: both given; the directory or the challenge's port given with
 *  neither; either given with a certificate or key; a domain that is no domain name (./acme
 *  `domainRefusal`); an address that is no IPv4 address or that the internet does not reach
 *  (./acme `addressRefusal`); a `--name` of another host; a directory that is not an `https:`
 *  address or that carries a login (its text is never repeated); a port that is none, or the
 *  world's own; a domain too long to be a world's name. */
function certifyAsked(options: ServeOptions, dir: string): CertifyAsked | undefined {
  const { domain, publicAddress, acmeDirectory, challengePort: port = '80' } = options;
  if (domain !== undefined && publicAddress !== undefined) {
    throw new WorldRefusal('give --domain or --public-address, not both');
  }
  const name = domain ?? publicAddress;
  if (name === undefined) {
    if (acmeDirectory !== undefined || options.challengePort !== undefined) {
      throw new WorldRefusal(
        '--acme-directory and --challenge-port go with --domain or --public-address',
      );
    }
    return undefined;
  }
  const type = domain === undefined ? 'ip' : 'dns';
  const [option, kind] = type === 'ip' ? ['--public-address', 'address'] : ['--domain', 'domain'];
  if (options.cert !== undefined || options.key !== undefined) {
    throw new WorldRefusal(`give ${option}, or --cert and --key, not both`);
  }
  const refusal =
    type === 'ip'
      ? addressRefusal(name)
      : (domainRefusal(name) ?? (isAuthority(name) ? undefined : NOT_A_DOMAIN));
  if (refusal !== undefined) throw new WorldRefusal(refusal);
  const given = options.name ?? name;
  if (
    given !== name &&
    !(given.startsWith(`${name}:`) && /^[0-9]+$/.test(given.slice(name.length + 1)))
  ) {
    throw new WorldRefusal(`--name must be the ${kind} given to ${option}, with or without a port`);
  }
  let directory = LETS_ENCRYPT;
  if (acmeDirectory !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(acmeDirectory);
    } catch {
      // Not an address.
    }
    if (
      url === undefined ||
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw new WorldRefusal('--acme-directory takes an https: address');
    }
    directory = acmeDirectory;
  }
  const challengePort = /^[0-9]{1,5}$/.test(port) ? Number(port) : 0;
  if (challengePort < 1 || challengePort > 65_535) {
    throw new WorldRefusal('--challenge-port takes a port from 1 to 65535');
  }
  const world = hostWorldOf(dir);
  if (challengePort === world.port) {
    throw new WorldRefusal("--challenge-port must not be the world's own port");
  }
  const dialled = dialledName(given, () => world.port);
  // The one spelling of a world's name, the client's: what a browser that checked the
  // certificate asks a ticket for.
  const listed = worldNameFor({
    kind: 'private',
    uri: `wss://${dialled}`,
    db: world.db,
    fingerprint: undefined,
  });
  if (listed === undefined || listed.length > WORLD_NAME_MAX) {
    throw new WorldRefusal(`${option} is too long to be a world's name`);
  }
  return { identifier: { type, value: name }, directory, challengePort, dialled, listed };
}

/** The address a browser joiner opens, which a world certified for its address has printed
 *  beside its invite. */
const browserAddress = (certify: CertifyAsked | undefined): string | undefined =>
  certify?.identifier.type === 'ip' ? `https://${certify.dialled}/` : undefined;

/** `gate`, closed only once `first` has settled: the gate also closes by itself when its host
 *  exits (./host `openWorld`), and nothing may be served a new certificate after that. */
function closedAfter(gate: Gate, first: () => Promise<void>): Gate {
  const close = async (): Promise<void> => {
    await first().catch(() => undefined);
    await gate.close();
  };
  const beyond = gate as Partial<HostGate>;
  return typeof beyond.listenBeyond === 'function'
    ? ({ close, listenBeyond: (options) => (gate as HostGate).listenBeyond(options) } as HostGate)
    : { close };
}

/** `gate`, telling `opened` of each listener beyond loopback it opens. */
function watched(
  gate: Pick<HostGate, 'listenBeyond'>,
  opened: (listener: BeyondListener) => void,
): Pick<HostGate, 'listenBeyond'> {
  return {
    listenBeyond: async (options) => {
      const listener = await gate.listenBeyond(options);
      opened(listener);
      return listener;
    },
  };
}

/** What a certifier's renewals do to a served world: a new certificate goes to the listener
 *  beyond loopback (`listener()`), and the world is told its names again through `name`. A
 *  telling still under way when `ending` settles is left behind, so a world that is stopping
 *  never waits for its host's answer. */
function renewalHooks(
  listener: () => BeyondListener | undefined,
  name: (listed: boolean) => Promise<void>,
  ending: Promise<void>,
): CertifierHooks {
  let ended = false;
  /** How each telling under way is left behind. */
  const leave = new Set<() => void>();
  void ending.then(() => {
    ended = true;
    for (const left of leave) left();
  });
  return {
    serve: (certPem, keyPem) => {
      const open = listener();
      if (open === undefined) throw new WorldRefusal('the world is not open to friends');
      open.recertify(certPem, keyPem);
    },
    name: (listed) =>
      new Promise<void>((resolve, reject) => {
        const left = (): void => reject(new WorldRefusal(STOPPED));
        if (ended) {
          left();
          return;
        }
        leave.add(left);
        name(listed)
          .then(resolve, reject)
          .finally(() => leave.delete(left));
      }),
  };
}

/** Call `name` every `TELL_AGAIN_MS` until a call resolves, which is said, or until the returned
 *  function is called: nothing is called or said from then on. A call the host is slow to answer
 *  holds up no later one. */
function tellAgain(deps: Pick<ServerDeps, 'timer' | 'say'>, name: () => Promise<void>): () => void {
  let ended = false;
  let cancel: () => void = () => undefined;
  const end = (): void => {
    ended = true;
    cancel();
  };
  const arm = (): void => {
    cancel = deps.timer(TELL_AGAIN_MS, () => {
      arm();
      name().then(
        () => {
          if (ended) return;
          end();
          deps.say('this world was told its name');
        },
        () => undefined,
      );
    });
  };
  arm();
  return end;
}

/** The certifier of what was asked for, for the world in `dir` served on `address`. An address
 *  is ordered under the authority's `shortlived` profile, the one Let's Encrypt certifies an
 *  address under; a domain names no profile. */
function certifierFor(
  deps: ServerDeps,
  certify: CertifyAsked,
  dir: string,
  address: string,
): Certifier {
  return deps.certifier({
    dir,
    directory: certify.directory,
    identifier: certify.identifier,
    ...(certify.identifier.type === 'ip' ? { profile: 'shortlived' } : {}),
    address,
    port: certify.challengePort,
  });
}

/** What a start was asked for, checked, with what the world's record and the host's answers
 *  settle. */
interface SettledOptions {
  /** The world's name. */
  readonly name: string;
  /** The domain or public address to certify. */
  readonly certify: CertifyAsked | undefined;
  /** The authority friends dial, when it is not the address listened on. */
  readonly dialled: string | undefined;
  readonly address: string;
  /** The host's own certificate. */
  readonly certificate: ReturnType<typeof givenCertificate> | undefined;
  readonly access: AccessRule;
  /** The password to set; `undefined` when none is needed or the one kept stays. */
  readonly password: string | undefined;
}

/** Settle what `options` ask for the world `id` in `dir`, putting to the host through `answered`
 *  what they leave open. Throws the refusals of `serve`, in its order, from a build that can host
 *  none to a password that is not one; writes nothing, holds no port and starts no process. */
async function settledOptions(
  deps: ServerDeps,
  id: string,
  dir: string,
  options: ServeOptions,
  answered: (ask: () => Promise<string | undefined>) => Promise<string | undefined>,
): Promise<SettledOptions> {
  const { paths, prepare } = deps;
  assertBuildHosts(deps.binary, prepare.module);
  const state = stateOf(dir);
  const newer = newerRefusal(paths, id, prepare.module);
  if (newer !== undefined) throw new WorldRefusal(newer);
  const certify = certifyAsked(options, dir);
  if ((options.cert === undefined) !== (options.key === undefined)) {
    throw new WorldRefusal('give --cert and --key together, or neither');
  }
  const dialled =
    certify?.dialled ??
    (options.name === undefined
      ? undefined
      : dialledName(options.name, () => hostWorldOf(dir).port));
  const address = listenAddress(options.address, deps.addresses());
  const certificate =
    options.cert === undefined || options.key === undefined
      ? undefined
      : givenCertificate(options.cert, options.key, { read: deps.read, nowMs: prepare.nowMs });
  const chosen = options.access ?? state.access ?? (await answered(deps.askAccess));
  const typed = typeof chosen === 'string' ? chosen.trim().toLowerCase() : undefined;
  const unchosen = requestRefusal({ access: typed, address }, [address]);
  if (unchosen !== undefined) throw new WorldRefusal(unchosen);
  // `requestRefusal` let it through, so it is one of the two rules.
  const access = typed as AccessRule;
  if (options.newPassword === true && access !== 'password') {
    throw new WorldRefusal("--new-password goes with the Password rule, and this world's is Open");
  }
  let password: string | undefined;
  if (
    access === 'password' &&
    (options.newPassword === true || !passwordKept(dir, prepare.tokens))
  ) {
    password = await answered(deps.askPassword);
    const refused = passwordRefusal(password);
    if (refused !== undefined) throw new WorldRefusal(refused);
  }
  return { name: state.name, certify, dialled, address, certificate, access, password };
}

/** What `reportedSteps` tells of an opening. */
interface StepReports {
  /** Where the host listens, before the step with it. */
  host(at: Endpoint): void;
  /** The step with the host as it starts, a promise that settles when the step has; `undefined`
   *  once it is over. */
  inFlight(step: Promise<void> | undefined): void;
  /** A step failed by itself. */
  failed(): void;
}

/** `steps`, telling `report` how they go. `goOn` throws when the opening is to end. */
function reportedSteps(steps: OpenSteps, report: StepReports, goOn: () => void): OpenSteps {
  const itsOwn = (error: unknown): never => {
    report.failed();
    throw error;
  };
  return {
    ...steps,
    beforeHost: async () => {
      await steps.beforeHost?.().catch(itsOwn);
    },
    withHost: async (at) => {
      report.host(at);
      let settled: () => void = () => undefined;
      report.inFlight(
        new Promise<void>((done) => {
          settled = done;
        }),
      );
      try {
        await steps.withHost?.(at).catch(itsOwn);
      } finally {
        report.inFlight(undefined);
        settled();
      }
      // A stop that waited for this step ends the opening here, with the world's records
      // saying what its data is.
      goOn();
    },
  };
}

/** Open the world to friends through `open`, print its invite and resolve with what was printed;
 *  `world.browser`, when there is one, is printed after it. `goOn` throws when the opening is to
 *  end; `opened` is called once the world is open, before anything is printed. */
async function openedToFriends(
  deps: Pick<ServerDeps, 'say'>,
  world: Pick<SettledOptions, 'name' | 'address' | 'access' | 'password'> & {
    readonly id: string;
    readonly port: number;
    readonly browser: string | undefined;
  },
  open: Friends['open'],
  goOn: () => void,
  opened: () => void,
): Promise<Served> {
  const { id, name, address, port, access, password } = world;
  const status: FriendsStatus = await open({
    access,
    address,
    ...(password === undefined ? {} : { password }),
  });
  goOn();
  if (status.open === null) throw new WorldRefusal(STOPPED);
  const { invite } = status.open;
  const { fingerprint } = JSON.parse(invite) as { fingerprint?: string };
  opened();
  deps.say(`serving world ${id} (${name}) on ${address}:${port}`);
  deps.say(`invite: ${invite}`);
  if (fingerprint !== undefined) deps.say(`fingerprint: ${fingerprint}`);
  if (world.browser !== undefined) deps.say(`browser: ${world.browser}`);
  return { address, port, invite, ...(fingerprint === undefined ? {} : { fingerprint }) };
}

/** Start serving world `id` to friends. Returns at once.
 *
 *  Before anything starts, each a refusal that wrote nothing, held no port and started or
 *  signalled no process, in this order: an id that is no world's; a build that can host none; a
 *  `state.json` that cannot be read; a world a newer build recorded (./worlds `newerRefusal`);
 *  what the options of a domain or a public address do not allow (`certifyAsked`); other options that do not go together
 *  or a name that is no authority; no address to listen on, or
 *  one that is not this computer's; a certificate or key that cannot be used (./worldCert
 *  `givenCertificate`); no choice of who may join (given, else recorded, else asked); a new
 *  password asked for under `open`; under `password` with none kept, or a new one asked for, a
 *  password that is not one; and the newer build's refusal again, for what was recorded while
 *  the questions waited.
 *
 *  Then the opening, bounded by `LISTED_OPEN_LIMIT_MS`: the shell's own steps under the world's
 *  port, the time it was served recorded, for a domain or a public address its certificate
 *  obtained or found kept (./acme; refused when there is none, and with a world that has no key
 *  of its own), the world told its names (a world that could not be, and has no certificate to
 *  keep, is told again every `TELL_AGAIN_MS` while it runs), and the world opened to friends.
 *  That is the first moment anything listens beyond loopback, but for what answers the
 *  authority's challenge while a certificate is ordered. That certificate is then kept current
 *  until the serving ends, which stops the certifier before the gate and the host close. */
export function serve(deps: ServerDeps, id: string, options: ServeOptions): Serving {
  const { paths, prepare } = deps;
  let stopAsked = false;
  let tellStop: () => void = () => undefined;
  const stopSignal = new Promise<undefined>((done) => {
    tellStop = () => done(undefined);
  });
  let opening: OpeningWorld | undefined;
  let friends: Friends | undefined;
  /** Settles when the step with the host has, while it runs. */
  let publishing: Promise<void> | undefined;
  /** Whether a step of the world's own failed (what comes before its host, or the step with it).
   *  A stop cuts neither, so such a failure is never the stop's doing. */
  let stepFailed = false;
  /** While the world is being opened to friends, which asks the host. */
  let toFriends = false;
  let late = false;
  let cancelLimit: () => void = () => undefined;
  /** For a domain or a public address: what keeps its certificate, and the listener it is
   *  served by. */
  let certifier: Certifier | undefined;
  let beyond: BeyondListener | undefined;
  /** Ends the tellings of a world that was not told its names at its start. */
  let endTelling: () => void = () => undefined;
  let endCertifying: () => void = () => undefined;
  const certifyingEnded = new Promise<void>((done) => {
    endCertifying = done;
  });
  const stopCertifier = async (): Promise<void> => {
    endCertifying();
    await certifier?.stop();
  };

  const closeAll = async (): Promise<void> => {
    endTelling();
    await stopCertifier();
    const door = friends?.close() ?? Promise.resolve();
    // An opening to friends in flight may be waiting for the host's answer: stopping the host
    // ends that wait. A world that is open has its listener closed first.
    if (!toFriends) await door;
    await opening?.close();
    await door;
  };
  const goOn = (): void => {
    if (stopAsked || late) throw new WorldRefusal(STOPPED);
  };
  /** The answer to a question, or nothing once a stop was asked for: a stop waits for no answer. */
  const answered = async (ask: () => Promise<string | undefined>): Promise<string | undefined> => {
    const answer = await Promise.race([ask(), stopSignal]);
    goOn();
    return answer;
  };

  const run = async (): Promise<Served> => {
    const dir = worldDir(paths, id);
    const asked = await settledOptions(deps, id, dir, options, answered);
    const { certify, address } = asked;

    // From here the world's port is taken and its files change.
    goOn();
    const since = newerRefusal(paths, id, prepare.module);
    if (since !== undefined) throw new WorldRefusal(since);
    let certified = true;
    const steps = withWorldCert(dir, worldSteps(paths, id, prepare), prepare.tokens, (why) => {
      certified = false;
      deps.warn(`this world has no certificate of its own: ${why}`);
    });
    // Where the host listens and the gate in front of it come from the opening itself.
    let host: Endpoint | undefined;
    let gate: Gate | undefined;
    cancelLimit = deps.timer(LISTED_OPEN_LIMIT_MS, () => {
      late = true;
      void closeAll().catch(() => undefined);
    });
    opening = openWorld(
      dir,
      deps.binary,
      deps.origin,
      {
        ...deps.host,
        startGate: async (given) => {
          const started = await deps.host.startGate(given);
          gate = certify === undefined ? started : closedAfter(started, stopCertifier);
          return gate;
        },
      },
      reportedSteps(
        steps,
        {
          host: (at) => {
            host = at;
          },
          inFlight: (step) => {
            publishing = step;
          },
          failed: () => {
            stepFailed = true;
          },
        },
        goOn,
      ),
    );
    const { port } = await opening.opened;
    goOn();
    if (host === undefined || gate === undefined) throw new WorldRefusal(STOPPED);
    const at: Endpoint = host;
    await touchPlayed(paths, id, prepare.nowMs(), prepare.files).catch((error: unknown) => {
      deps.warn(`the time this world was served was not recorded: ${messageOf(error)}`);
    });
    goOn();
    let issued: Certified | undefined;
    if (certify !== undefined) {
      if (!certified) throw new WorldRefusal('this world has no key of its own to certify');
      certifier = certifierFor(deps, certify, dir, address);
      issued = await certifier.start();
      goOn();
    }
    /** Tell the world its own name, and its domain's or its address's while `listed`. */
    const named = (listed: boolean): Promise<void> =>
      nameByCertificate(
        paths,
        id,
        at,
        prepare,
        listed && certify !== undefined ? [certify.listed] : [],
      );
    let told = false;
    if (certified) {
      // The refusals of ./worldCert, ./worlds and ./publish hold no key and no token.
      await named(issued?.named === true).then(
        () => {
          told = true;
        },
        (error: unknown) => {
          deps.warn(`this world was not told its name: ${messageOf(error)}`);
        },
      );
      goOn();
    }
    // A certifier has the world told again at each of its wakes.
    if (!told && certifier === undefined) {
      endTelling = tellAgain(deps, () => named(false));
    }
    const served =
      issued === undefined
        ? asked.certificate
        : { certPem: issued.certPem, keyPem: issued.keyPem, worldKey: true as const };
    const toOpen = createFriends({
      paths,
      id,
      host: at,
      gate: watched(beyondOf(gate), (listener) => {
        beyond = listener;
      }),
      prepare,
      hash: deps.hash,
      salt: () => deps.salt(),
      nowMs: () => deps.nowMs(),
      page: deps.page,
      addresses: () => deps.addresses(),
      ...(served === undefined ? {} : { certificate: served }),
      ...(asked.dialled === undefined ? {} : { dialled: asked.dialled }),
    });
    friends = toOpen;
    return openedToFriends(
      deps,
      {
        id,
        name: asked.name,
        port,
        address,
        access: asked.access,
        password: asked.password,
        browser: browserAddress(certify),
      },
      (request) => {
        toFriends = true;
        return toOpen.open(request).finally(() => {
          toFriends = false;
        });
      },
      goOn,
      () => {
        cancelLimit();
        certifier?.keep(renewalHooks(() => beyond, named, certifyingEnded));
      },
    );
  };

  let finish: () => void = () => undefined;
  const ended = new Promise<void>((done) => {
    finish = done;
  });
  const opened = run().then(
    (served) => {
      // A host that exits by itself takes the listener beyond loopback with it.
      void opening?.ended.then(closeAll).then(finish, finish);
      return served;
    },
    async (error: unknown) => {
      // Read as the opening ends: a stop asked for while what is left of it closes ended nothing.
      const byStop = stopAsked && !stepFailed;
      cancelLimit();
      await closeAll().catch(() => undefined);
      finish();
      if (late) {
        throw new WorldRefusal(`it did not open within ${LISTED_OPEN_LIMIT_MS / 1000} seconds`);
      }
      throw byStop ? new StopRefusal(messageOf(error)) : new WorldRefusal(messageOf(error));
    },
  );
  opened.catch(() => undefined);

  let stopping: Promise<void> | undefined;
  let aborting: Promise<void> | undefined;
  return {
    opened,
    ended,
    stop: () => {
      stopping ??= (async () => {
        stopAsked = true;
        tellStop();
        await publishing;
        await closeAll().catch(() => undefined);
        await ended;
      })();
      return stopping;
    },
    abort: () => {
      aborting ??= (async () => {
        stopAsked = true;
        tellStop();
        await closeAll().catch(() => undefined);
        await ended;
      })();
      return aborting;
    },
  };
}

/** Whether `path`, which need not exist, lies in the directory `root` or is it: its parent is
 *  taken by its real path, so a link that leads there counts. Throws when the parent is not
 *  there. */
function insideOf(path: string, root: string): boolean {
  const real = join(realpathSync(dirname(path)), basename(path));
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // A root that is not there holds nothing.
  }
  return real === realRoot || real.startsWith(realRoot + sep);
}

/** What a backup keeps of a state: what the data is, and nothing of who may join it. */
function keptState({ name, module, ordinal, lastPlayed }: WorldState): WorldState {
  return { name, module, ...(ordinal === undefined ? {} : { ordinal }), lastPlayed };
}

/** Why the world whose record is `state` is not one a copy is made of or put back from. */
function unsettled(state: WorldState, what: string): string | undefined {
  if (state.module === null) return `${what} was never started; start it once first`;
  if (state.upgrading !== undefined) {
    return `${what} has an upgrade that did not finish; start it once first`;
  }
  return undefined;
}

/** Copy the closed world `id` to the new directory `to`: its `data/`, its `world.json` and what
 *  its `state.json` says of the data, and none of its credentials (no owner token, no keys, no
 *  certificate key, no password record).
 *
 *  Refused with nothing written, held or signalled: an id that is no world's; a build with no
 *  module record; a state that cannot be read; a world a newer build recorded; a world never
 *  started or with an unfinished upgrade; a `to` inside the worlds or their upgrade copies; a
 *  `to`, or a `<to>.partial`, that exists. Then the world's port is held for the whole copy
 *  (./host `takeWorld`): a world being served is refused, and a host a killed command left is
 *  stopped first. The copy is made in `<to>.partial`, for the user alone, and renamed once its
 *  `state.json` is written: a `to` that exists is a whole backup. */
export async function backup(deps: ServerDeps, id: string, to: string): Promise<void> {
  const { paths, prepare } = deps;
  const { files } = prepare;
  const dir = worldDir(paths, id);
  prepare.module();
  const before = unsettledOrNewer(dir, stateOf(dir), prepare, 'this world');
  if (before !== undefined) throw new WorldRefusal(before);
  const target = resolve(to);
  const partial = `${target}.partial`;
  let inside: boolean;
  try {
    inside = insideOf(target, paths.worlds) || insideOf(target, paths.backups);
  } catch {
    throw new WorldRefusal(`the directory to put the backup in is not there: ${dirname(target)}`);
  }
  if (inside) {
    throw new WorldRefusal("put the backup outside the worlds' own directories");
  }
  if (present(target)) throw new WorldRefusal(`${target} is already there; name a new directory`);
  if (present(partial)) {
    throw new WorldRefusal(
      `${partial} is there, left by a backup that did not finish; remove it or name another directory`,
    );
  }

  const release = await takeWorld(dir, deps.origin, deps.host);
  let made = false;
  try {
    // Read again with the port held: nothing changes the world from here.
    const state = stateOf(dir);
    const since = unsettledOrNewer(dir, state, prepare, 'this world');
    if (since !== undefined) throw new WorldRefusal(since);
    const world = recordOf(join(dir, 'world.json'));
    if (world === undefined) throw new WorldRefusal("this world's world.json cannot be read");
    mkdirSync(partial, { mode: 0o700 });
    made = true;
    await files.copyTree(join(dir, 'data'), join(partial, 'data'));
    // The file names a process of this computer, and no world's data.
    await files.removeTree(join(partial, 'data', 'spacetime.pid'));
    await files.writeWhole(join(partial, 'world.json'), world);
    await files.writeWhole(join(partial, 'state.json'), JSON.stringify(keptState(state)));
    await files.rename(partial, target);
  } catch (error) {
    if (made) await files.removeTree(partial).catch(() => undefined);
    throw error instanceof WorldRefusal ? error : new WorldRefusal(messageOf(error));
  } finally {
    await release();
  }
}

/** `newerRefusalAt` for the directory `dir`, then `unsettled` for its `state`. */
function unsettledOrNewer(
  dir: string,
  state: WorldState,
  prepare: PrepareDeps,
  what: string,
): string | undefined {
  return newerRefusalAt(dir, prepare.module) ?? unsettled(state, what);
}

/** Put the data of the backup at `from` in the place of world `id`'s, in a directory that holds
 *  the world's credentials: its `keys/` and an owner token its key signed. The backup is never
 *  changed, and the data it replaces is not kept.
 *
 *  Refused with nothing written, held or signalled: an id that is no world's; a build with no
 *  module record; a `from` that is not a whole backup, or one of a world never started, with an
 *  unfinished upgrade, or of a newer build; no directory for the world; a state there that
 *  cannot be read, or of a newer build; missing keys; an owner token that is missing, unusable
 *  or another key's; a backup of another world's database.
 *
 *  Then, with the world's port held (./host `takeWorld`), the state and the newer build's refusal
 *  are read again and the backup's data is copied in beside the world's (./worlds `copyBeside`):
 *  a copy that cannot be made is refused and leaves the world's data and state as they were. In
 *  a directory a cut restore left with no state, its data set aside and none in place, the data
 *  set aside is put back first, so no later failure loses it.
 *  Only then is `state.json` removed, so that until the restore has finished no start opens the
 *  world; the data is put in place and the state written last (`swapIn`): the backup's, with the
 *  choice of who may join and the player the directory had. A restore cut short while it copied
 *  leaves the world as it was, with a part copy its next start removes; one cut after that is
 *  finished by running it again. */
export async function restore(deps: ServerDeps, id: string, from: string): Promise<void> {
  const { paths, prepare } = deps;
  const { files } = prepare;
  const dir = worldDir(paths, id);
  prepare.module();
  const source = resolve(from);
  const notBackup = (): WorldRefusal =>
    new WorldRefusal(
      `${source} is not a backup: it holds no whole state.json, world.json and data`,
    );
  const kept = parseWorldState(recordOf(join(source, 'state.json')) ?? '');
  const worldText = recordOf(join(source, 'world.json'));
  if (kept === undefined || worldText === undefined || !isDirectory(join(source, 'data'))) {
    throw notBackup();
  }
  let db: string;
  try {
    db = parseWorld(worldText).db;
  } catch {
    throw notBackup();
  }
  const refusedBackup =
    unsettled(kept, 'the world of this backup') ?? newerRefusalAt(source, prepare.module);
  if (refusedBackup !== undefined) throw new WorldRefusal(refusedBackup);
  if (!isDirectory(dir)) {
    throw new WorldRefusal(
      `there is no directory for this world; make ${dir} and put the world's credentials there (keys, owner-token, tls)`,
    );
  }
  if (present(join(dir, 'state.json'))) stateOf(dir);
  const newer = newerRefusalAt(dir, prepare.module);
  if (newer !== undefined) throw new WorldRefusal(newer);
  if (!present(join(dir, 'keys', 'id_ecdsa')) || !present(join(dir, 'keys', 'id_ecdsa.pub'))) {
    throw new WorldRefusal(
      `the world's keys are missing: put its keys directory (id_ecdsa, id_ecdsa.pub) in ${dir}`,
    );
  }
  let token: string | undefined;
  try {
    token = readOwnerToken(dir, prepare.tokens);
  } catch (error) {
    throw error instanceof WorldRefusal ? error : new WorldRefusal(messageOf(error));
  }
  if (token === undefined) {
    throw new WorldRefusal(`the world's owner token is missing: put its owner-token in ${dir}`);
  }
  if (tokenIdentity(token, publicKeyOf(dir)) === undefined) {
    throw new WorldRefusal("the world's owner token was not made by the world's keys");
  }
  const ownWorld = present(join(dir, 'world.json')) ? hostWorldOf(dir).db : `world-${id}`;
  if (db !== ownWorld) {
    throw new WorldRefusal('this backup is of another world');
  }
  if (!present(join(dir, 'tls', 'key.pem'))) {
    deps.warn(
      `${join('tls', 'key.pem')} is not in ${dir}: the next start makes the world a new certificate, and every invite given out ends`,
    );
  }

  if (!present(join(dir, 'world.json'))) await files.writeWhole(join(dir, 'world.json'), worldText);
  const release = await takeWorld(dir, deps.origin, deps.host);
  try {
    // Read again with the port held: nothing else changes the world from here.
    const had = present(join(dir, 'state.json')) ? stateOf(dir) : undefined;
    const since = newerRefusalAt(dir, prepare.module);
    if (since !== undefined) throw new WorldRefusal(since);
    // A restore cut between its two renames left no state, the data it was replacing as
    // `data.failed` and none in place: back it goes, for the copy below removes what is set
    // aside. With a state, what is set aside is an upgrade's that the next start undoes.
    const [data, aside] = [join(dir, 'data'), join(dir, 'data.failed')];
    if (had === undefined && !present(data) && present(aside)) await files.rename(aside, data);
    await copyBeside(dir, join(source, 'data'), files).catch((error: unknown) => {
      if (!(error instanceof CopyRefusal)) throw error;
      // With no state the directory is one a cut restore left: it stays one `start` refuses.
      const unchanged = had === undefined ? '' : "; the world's data and state were not changed";
      throw new WorldRefusal(`the backup could not be copied (${error.message})${unchanged}`);
    });
    await files.removeTree(join(dir, 'state.json'));
    // The next start tells the world its certificate's name again.
    await files.removeTree(join(dir, 'tls', 'named'));
    await swapIn(
      dir,
      {
        ...keptState(kept),
        ...(had?.player === undefined ? {} : { player: had.player }),
        ...(had?.access === undefined ? {} : { access: had.access }),
      },
      files,
    );
  } catch (error) {
    throw error instanceof WorldRefusal ? error : new WorldRefusal(messageOf(error));
  } finally {
    await release();
  }
}
