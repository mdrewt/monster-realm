// A world's key pair and certificate: made once, the same at every later call, repaired only from
// the same key, and refused, never replaced, when the key cannot be used.
import { execFileSync, spawn } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  X509Certificate,
} from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as tls from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type OpenSteps, WorldRefusal } from './host';
import type { Endpoint } from './hostGate';
import type { OwnerSession } from './publish';
import {
  certificateFingerprint,
  ensureWorldCert,
  FINGERPRINT,
  givenCertificate,
  nameByCertificate,
  readCertificateFile,
  selfSignedCertificate,
  type WorldCert,
  withWorldCert,
} from './worldCert';
import {
  nodeTokenDeps,
  nodeWorldFiles,
  type PrepareDeps,
  type TokenDeps,
  type WorldPaths,
} from './worlds';

const FAULTS = vi.hoisted(() => ({
  /** The path a look at (`lstatSync`) fails, and the code it fails with. */
  lstat: undefined as { readonly path: string; readonly code: string } | undefined,
}));

/** The real file system, but for the one fault a test sets. */
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const lstat = (...args: Parameters<typeof real.lstatSync>) => {
    const fault = FAULTS.lstat;
    if (fault !== undefined && args[0] === fault.path) {
      throw Object.assign(new Error(`${fault.code}: lstat '${fault.path}'`), { code: fault.code });
    }
    return real.lstatSync(...args);
  };
  return { ...real, lstatSync: lstat as typeof real.lstatSync };
});

const POSIX = process.platform !== 'win32';
const posixIt = it.skipIf(!POSIX);
const KEY_MAX_BYTES = 8192;

const TOKENS: TokenDeps = POSIX
  ? {
      platform: process.platform,
      run: () => {
        throw new Error('no command is needed here');
      },
    }
  : nodeTokenDeps();

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  FAULTS.lstat = undefined;
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryDirectory(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-cert-')));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const keyPath = (dir: string): string => join(dir, 'tls', 'key.pem');
const certPath = (dir: string): string => join(dir, 'tls', 'cert.pem');
const modeOf = (path: string): number => statSync(path).mode & 0o777;

/** Every entry under `root` with its mode and content. */
function tree(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (path: string, name: string): void => {
    const stat = lstatSync(path);
    const mode = (stat.mode & 0o777).toString(8);
    if (stat.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else if (stat.isDirectory()) {
      found[name] = `directory ${mode}`;
      for (const entry of readdirSync(path).sort()) walk(join(path, entry), `${name}/${entry}`);
    } else found[name] = `file ${mode} ${readFileSync(path).toString('base64')}`;
  };
  walk(root, '.');
  return found;
}

const newKey = (namedCurve = 'prime256v1'): string =>
  generateKeyPairSync('ec', { namedCurve })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();

/** The SHA-256 of the SubjectPublicKeyInfo of the key in `keyPem`, worked out here. */
const spkiOf = (keyPem: string): string =>
  createHash('sha256')
    .update(createPublicKey(keyPem).export({ type: 'spki', format: 'der' }))
    .digest('hex');

const keyLines = (keyPem: string): string[] =>
  keyPem.split('\n').filter((line) => line !== '' && !line.startsWith('-----'));

function expectNoKey(text: string, keyPem: string): void {
  const lines = keyLines(keyPem);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.filter((line) => text.includes(line))).toEqual([]);
}

/** The message of the `WorldRefusal` that `work` throws. */
function refusalOf(work: () => unknown): string {
  let failure: unknown;
  try {
    work();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(WorldRefusal);
  const { message } = failure as WorldRefusal;
  expect(message).not.toBe('');
  return message;
}

/** A world's directory with its pair made. */
function made(): { dir: string; pair: WorldCert } {
  const dir = temporaryDirectory();
  return { dir, pair: ensureWorldCert(dir, TOKENS) };
}

/** The PKCS#8 header, in parts because the repo's secret scan reads the whole header as a key. */
const PKCS8_HEAD = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');

describe('ensureWorldCert, the first call', () => {
  it('[lpw-18.1] makes the pair it returns, with no scratch file left', () => {
    const { dir, pair } = made();
    expect(readdirSync(join(dir, 'tls')).sort()).toEqual(['cert.pem', 'key.pem']);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(pair.keyPem);
    expect(readFileSync(certPath(dir), 'utf8')).toBe(pair.certPem);
  });

  it('[lpw-18.1] makes the pair in a tls directory that is still empty', () => {
    const dir = temporaryDirectory();
    mkdirSync(join(dir, 'tls'), { mode: 0o700 });
    const { keyPem } = ensureWorldCert(dir, TOKENS);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(keyPem);
  });

  posixIt('[lpw-18.1] keeps the directory and the key for the user alone', () => {
    const { dir } = made();
    expect(modeOf(join(dir, 'tls'))).toBe(0o700);
    expect(modeOf(keyPath(dir))).toBe(0o600);
  });

  it('[lpw-18.1] the key is a PKCS#8 PEM P-256 key', () => {
    const { pair } = made();
    expect(pair.keyPem.startsWith(`${PKCS8_HEAD}\n`)).toBe(true);
    const key = createPublicKey(pair.keyPem);
    expect(key.asymmetricKeyType).toBe('ec');
    expect(key.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
  });

  it('[lpw-18.1] the certificate is over that key and signed by it', () => {
    const { pair } = made();
    const certificate = new X509Certificate(pair.certPem);
    expect(certificate.publicKey.equals(createPublicKey(pair.keyPem))).toBe(true);
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(certificate.issuer).toBe(certificate.subject);
  });

  it("[lpw-18.1] the fingerprint is the SHA-256 of the key's SPKI in lowercase hex", () => {
    const { pair } = made();
    expect(pair.fingerprint).toMatch(FINGERPRINT);
    expect(pair.fingerprint).toBe(spkiOf(pair.keyPem));
    expect(certificateFingerprint(pair.certPem)).toBe(pair.fingerprint);
  });

  it('[lpw-18.1] two worlds have two keys', () => {
    expect(made().pair.fingerprint).not.toBe(made().pair.fingerprint);
  });

  it('[lpw-18.1] a TLS 1.3 server presents that certificate', async () => {
    const { pair } = made();
    const server = tls.createServer(
      { key: pair.keyPem, cert: pair.certPem, minVersion: 'TLSv1.3' },
      (socket) => {
        socket.on('error', () => undefined);
        socket.end();
      },
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const client = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
    cleanups.push(() => {
      client.destroy();
    });
    await once(client, 'secureConnect');
    expect(client.getProtocol()).toBe('TLSv1.3');
    expect(client.getPeerX509Certificate()?.fingerprint256).toBe(
      new X509Certificate(pair.certPem).fingerprint256,
    );
  });
});

describe('ensureWorldCert, a later call', () => {
  it('[lpw-18.1] a second and a third call return the same certificate, key and fingerprint', () => {
    const { dir, pair } = made();
    expect(ensureWorldCert(dir, TOKENS)).toEqual(pair);
    expect(ensureWorldCert(dir, TOKENS)).toEqual(pair);
  });

  it('[lpw-18.1] a second call rewrites nothing', () => {
    const { dir } = made();
    const before = tree(dir);
    const paths = [keyPath(dir), certPath(dir), join(dir, 'tls')];
    for (const path of paths) utimesSync(path, 1_000, 1_000);
    ensureWorldCert(dir, TOKENS);
    expect(paths.map((path) => statSync(path).mtimeMs)).toEqual([1_000_000, 1_000_000, 1_000_000]);
    expect(tree(dir)).toEqual(before);
  });

  it.each([
    { label: 'missing', damage: (path: string): void => rmSync(path) },
    { label: 'empty', damage: (path: string): void => writeFileSync(path, '') },
    { label: 'garbage', damage: (path: string): void => writeFileSync(path, 'no certificate') },
    {
      label: "another key's",
      damage: (path: string): void => writeFileSync(path, selfSignedCertificate(newKey())),
    },
  ])('[lpw-18.1] a certificate that is $label is written again over the same key', ({ damage }) => {
    const { dir, pair } = made();
    damage(certPath(dir));
    const repaired = ensureWorldCert(dir, TOKENS);
    expect(repaired.fingerprint).toBe(pair.fingerprint);
    expect(repaired.keyPem).toBe(pair.keyPem);
    expect(certificateFingerprint(repaired.certPem)).toBe(pair.fingerprint);
    expect(readFileSync(certPath(dir), 'utf8')).toBe(repaired.certPem);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(pair.keyPem);
    expect(ensureWorldCert(dir, TOKENS)).toEqual(repaired);
  });
});

describe('ensureWorldCert, a key it cannot use', () => {
  const KEY_REFUSED = "the world's certificate key cannot be used: ";

  /** Spoil a good pair, then expect a refusal that shows no key and changes nothing. */
  function refusedAfter(spoil: (dir: string) => void): string {
    const { dir, pair } = made();
    spoil(dir);
    const before = tree(dir);
    const message = refusalOf(() => ensureWorldCert(dir, TOKENS));
    expectNoKey(message, pair.keyPem);
    expect(tree(dir)).toEqual(before);
    return message;
  }

  const overwriteKey = (dir: string, text: string): void => {
    writeFileSync(keyPath(dir), text, { mode: 0o600 });
  };

  posixIt.each([0o644, 0o640, 0o620, 0o602])(
    '[lpw-18.1] refuses a key with a group or other permission bit (mode %i)',
    (mode) => {
      const message = refusedAfter((dir) => chmodSync(keyPath(dir), mode));
      expect(message.startsWith(KEY_REFUSED)).toBe(true);
    },
  );

  posixIt('[lpw-18.1] refuses a key that is a link to a good one', () => {
    const message = refusedAfter((dir) => {
      const elsewhere = join(temporaryDirectory(), 'key.pem');
      renameSync(keyPath(dir), elsewhere);
      symlinkSync(elsewhere, keyPath(dir));
    });
    expect(message.startsWith(KEY_REFUSED)).toBe(true);
  });

  posixIt(
    '[lpw-18.1] refuses a key that is a link to nothing, and writes no key through it',
    () => {
      const target = join(temporaryDirectory(), 'key.pem');
      refusedAfter((dir) => {
        rmSync(certPath(dir));
        rmSync(keyPath(dir));
        symlinkSync(target, keyPath(dir));
      });
      expect(existsSync(target)).toBe(false);
    },
  );

  posixIt('[lpw-18.1] refuses a key another user owns, and takes it once the user does', () => {
    const { dir, pair } = made();
    const { uid } = statSync(keyPath(dir));
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    try {
      expectNoKey(
        refusalOf(() => ensureWorldCert(dir, TOKENS)),
        pair.keyPem,
      );
    } finally {
      getuid.mockRestore();
    }
    expect(ensureWorldCert(dir, TOKENS)).toEqual(pair);
  });

  it('[lpw-18.1] refuses a directory in the place of the key', () => {
    refusedAfter((dir) => {
      rmSync(keyPath(dir));
      mkdirSync(keyPath(dir), { mode: 0o700 });
    });
  });

  it.each([
    { label: 'words', text: () => 'hunter2 is the word' },
    { label: 'nothing', text: () => '' },
    { label: 'a P-384 key', text: () => newKey('secp384r1') },
    {
      label: 'a public key',
      text: () => createPublicKey(newKey()).export({ type: 'spki', format: 'pem' }).toString(),
    },
  ])('[lpw-18.1] refuses a key file holding $label, unquoted', ({ text }) => {
    const message = refusedAfter((dir) => overwriteKey(dir, text()));
    expect(message.startsWith(KEY_REFUSED)).toBe(true);
    expect(message).not.toContain('hunter2');
  });

  it('[lpw-18.1] reads a key file of 8192 bytes and refuses a larger one', () => {
    const { dir, pair } = made();
    overwriteKey(dir, pair.keyPem.padEnd(KEY_MAX_BYTES, '\n'));
    expect(ensureWorldCert(dir, TOKENS).fingerprint).toBe(pair.fingerprint);
    overwriteKey(dir, pair.keyPem.padEnd(KEY_MAX_BYTES + 1, '\n'));
    const before = tree(dir);
    expectNoKey(
      refusalOf(() => ensureWorldCert(dir, TOKENS)),
      pair.keyPem,
    );
    expect(tree(dir)).toEqual(before);
  });

  it('[lpw-18.1] refuses a certificate whose key is gone, and draws no new key', () => {
    refusedAfter((dir) => rmSync(keyPath(dir)));
  });

  it.each([
    'EACCES',
    'EIO',
    'ELOOP',
  ])('[lpw-18.1] refuses a key it cannot look at (%s) and writes no new one', (code) => {
    const { dir, pair } = made();
    // With no certificate there, a key taken for absent would be drawn again over this one.
    rmSync(certPath(dir));
    const before = tree(dir);
    FAULTS.lstat = { path: keyPath(dir), code };
    const message = refusalOf(() => ensureWorldCert(dir, TOKENS));
    FAULTS.lstat = undefined;
    expect(message.startsWith(KEY_REFUSED)).toBe(true);
    expect(message).not.toContain(dir);
    expectNoKey(message, pair.keyPem);
    expect(tree(dir)).toEqual(before);
    expect(ensureWorldCert(dir, TOKENS).fingerprint).toBe(pair.fingerprint);
  });

  it('[lpw-18.1] never writes a second key over one it cannot use', () => {
    const dir = temporaryDirectory();
    mkdirSync(join(dir, 'tls'), { mode: 0o700 });
    overwriteKey(dir, 'a damaged key');
    refusalOf(() => ensureWorldCert(dir, TOKENS));
    expect(readFileSync(keyPath(dir), 'utf8')).toBe('a damaged key');
    expect(readdirSync(join(dir, 'tls'))).toEqual(['key.pem']);
  });

  it('[lpw-18.1] refuses a file in the place of the tls directory', () => {
    const dir = temporaryDirectory();
    writeFileSync(join(dir, 'tls'), 'a file');
    const before = tree(dir);
    refusalOf(() => ensureWorldCert(dir, TOKENS));
    expect(tree(dir)).toEqual(before);
  });

  posixIt('[lpw-18.1] refuses a link to a good tls directory', () => {
    const good = made();
    const dir = temporaryDirectory();
    symlinkSync(join(good.dir, 'tls'), join(dir, 'tls'));
    const before = [tree(dir), tree(good.dir)];
    expectNoKey(
      refusalOf(() => ensureWorldCert(dir, TOKENS)),
      good.pair.keyPem,
    );
    expect([tree(dir), tree(good.dir)]).toEqual(before);
  });

  posixIt('[lpw-18.1] refuses a link to an empty directory and writes nothing there', () => {
    const elsewhere = temporaryDirectory();
    const dir = temporaryDirectory();
    symlinkSync(elsewhere, join(dir, 'tls'));
    refusalOf(() => ensureWorldCert(dir, TOKENS));
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

describe('ensureWorldCert on Windows', () => {
  const SID = 'S-1-5-21-1111-2222-3333-1001';
  const WHOAMI = `"DESKTOP\\Smith, J","${SID}"\r\n`;

  interface Run {
    readonly program: string;
    readonly args: readonly string[];
  }

  const answers = (program: string): string => (program === 'whoami' ? WHOAMI : '');

  function windows(
    dir: string,
    answer: (program: string, args: readonly string[]) => string = answers,
  ): {
    deps: TokenDeps;
    runs: Run[];
    atIcacls: { size: number; besideKey: boolean; keyExists: boolean }[];
  } {
    vi.stubEnv('SystemRoot', 'D:\\WinRoot');
    vi.stubEnv('SYSTEMROOT', 'D:\\WinRoot');
    const runs: Run[] = [];
    const atIcacls: { size: number; besideKey: boolean; keyExists: boolean }[] = [];
    const deps: TokenDeps = {
      platform: 'win32',
      run: (command, args) => {
        const program = (command.split(/[\\/]/).at(-1) ?? '').toLowerCase().replace(/\.exe$/, '');
        runs.push({ program, args: [...args] });
        if (program === 'icacls') {
          atIcacls.push({
            size: statSync(args[0]).size,
            besideKey: dirname(args[0]) === join(dir, 'tls') && basename(args[0]) !== 'key.pem',
            keyExists: existsSync(keyPath(dir)),
          });
        }
        return answer(program, args);
      },
    };
    return { deps, runs, atIcacls };
  }

  it('[lpw-18.1] closes the key file to others while it is still empty, then writes the key', () => {
    const dir = temporaryDirectory();
    const { deps, atIcacls } = windows(dir);
    const { keyPem } = ensureWorldCert(dir, deps);
    const stillEmpty = { size: 0, besideKey: true, keyExists: false };
    expect(atIcacls).toEqual([stillEmpty, stillEmpty]);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(keyPem);
    expect(readdirSync(join(dir, 'tls')).sort()).toEqual(['cert.pem', 'key.pem']);
  });

  it("[lpw-18.1] grants the key file to the user's SID alone", () => {
    const dir = temporaryDirectory();
    const { deps, runs } = windows(dir);
    ensureWorldCert(dir, deps);
    expect(runs.map(({ program }) => program)).toEqual(['whoami', 'icacls', 'icacls']);
    expect(runs[0].args).toEqual(['/user', '/fo', 'csv', '/nh']);
    expect(runs[1].args.slice(1)).toEqual(['/reset']);
    expect(runs[2].args.slice(1)).toEqual(['/inheritance:r', '/grant:r', `*${SID}:F`]);
    expect(runs[2].args[0]).toBe(runs[1].args[0]);
  });

  it('[lpw-18.1] gives the key to no command', () => {
    const dir = temporaryDirectory();
    const { deps, runs } = windows(dir);
    const { keyPem } = ensureWorldCert(dir, deps);
    expect(runs).toHaveLength(3);
    for (const { args } of runs) expectNoKey(args.join('\n'), keyPem);
  });

  it.each([
    ['whoami', '/user'],
    ['icacls', '/reset'],
    ['icacls', '/grant:r'],
  ])('[lpw-18.1] keeps no key when %s %s fails, and makes the pair at the next call', (failing, flag) => {
    const dir = temporaryDirectory();
    const { deps } = windows(dir, (program, args) => {
      if (program === failing && args.includes(flag)) throw new Error('Access is denied.');
      return answers(program);
    });
    refusalOf(() => ensureWorldCert(dir, deps));
    const files = Object.values(tree(dir)).filter((entry) => !entry.startsWith('directory'));
    expect(files).toEqual([]);
    const { keyPem } = ensureWorldCert(dir, windows(dir).deps);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(keyPem);
  });

  it('[lpw-18.1] reads the key without a check of the POSIX mode bits', () => {
    const { dir, pair } = made();
    chmodSync(keyPath(dir), 0o644);
    expect(ensureWorldCert(dir, windows(dir).deps)).toEqual(pair);
  });
});

describe('certificateFingerprint', () => {
  const PEM = selfSignedCertificate(newKey());

  it.each([
    { label: 'nothing', text: '' },
    { label: 'words', text: 'not a certificate' },
    { label: 'a certificate cut short', text: PEM.slice(0, 120) },
    {
      label: 'a PEM of nonsense',
      text: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
    },
    { label: 'a private key', text: newKey() },
  ])('[lpw-18.1] is undefined for $label', ({ text }) => {
    expect(certificateFingerprint(text)).toBeUndefined();
  });
});

describe('selfSignedCertificate', () => {
  it('[lpw-18.1] two certificates of one key have the fingerprint of that key', () => {
    const key = newKey();
    expect(certificateFingerprint(selfSignedCertificate(key))).toBe(spkiOf(key));
    expect(certificateFingerprint(selfSignedCertificate(key))).toBe(spkiOf(key));
  });
});

describe('withWorldCert', () => {
  const HOST: Endpoint = { address: '127.44.5.6', port: 40_123 };

  function rig(dir: string, over: OpenSteps = {}) {
    const report = vi.fn((_message: string): void => undefined);
    const wrapped = withWorldCert(dir, over, TOKENS, report);
    return { report, wrapped };
  }

  it('[lpw-18.1] has the pair on disk before the given step runs', async () => {
    const dir = temporaryDirectory();
    const seen: boolean[] = [];
    const beforeHost = async (): Promise<void> => {
      seen.push(existsSync(keyPath(dir)) && existsSync(certPath(dir)));
    };
    const { report, wrapped } = rig(dir, { beforeHost });
    await wrapped.beforeHost?.();
    expect(seen).toEqual([true]);
    expect(report).not.toHaveBeenCalled();
  });

  it('[lpw-18.1] makes the pair for steps that have nothing to do before the host', async () => {
    const dir = temporaryDirectory();
    await rig(dir).wrapped.beforeHost?.();
    expect(existsSync(keyPath(dir))).toBe(true);
  });

  it('[lpw-18.1] reports a refusal of the certificate and still runs the given step', async () => {
    const { dir } = made();
    rmSync(keyPath(dir));
    const refusal = refusalOf(() => ensureWorldCert(dir, TOKENS));
    const beforeHost = vi.fn(async (): Promise<void> => undefined);
    const { report, wrapped } = rig(dir, { beforeHost });
    await wrapped.beforeHost?.();
    expect(report.mock.calls).toEqual([[refusal]]);
    expect(beforeHost).toHaveBeenCalledTimes(1);
  });

  it('[lpw-18.1] passes on a refusal of the given step', async () => {
    const refusal = new WorldRefusal('the world cannot be opened (test)');
    const { report, wrapped } = rig(temporaryDirectory(), {
      beforeHost: () => Promise.reject(refusal),
    });
    await expect(wrapped.beforeHost?.()).rejects.toBe(refusal);
    expect(report).not.toHaveBeenCalled();
  });

  it('[lpw-18.1] leaves the step with the host and abort to the given steps', async () => {
    const withHost = vi.fn(async (_host: Endpoint): Promise<void> => undefined);
    const abort = vi.fn((): void => undefined);
    const { wrapped } = rig(temporaryDirectory(), { withHost, abort });
    await wrapped.withHost?.(HOST);
    expect(withHost.mock.calls).toEqual([[HOST]]);
    expect(abort).not.toHaveBeenCalled();
    wrapped.abort?.();
    expect(abort).toHaveBeenCalledTimes(1);
  });
});

describe('nameByCertificate', () => {
  const ID = '0123456789abcdef';
  const DB = `world-${ID}`;
  const HOST: Endpoint = { address: '127.44.5.6', port: 40_123 };
  /** Shaped as a token is; the fake host checks no signature. */
  const OWNER_TOKEN = ['aGVhZA', 'Ym9keQ', 'c2lnbmVk'].join('.');

  interface Named {
    readonly db: string;
    readonly token: string;
    readonly names: readonly string[];
  }

  /** A world with its owner token and no certificate, and a host that notes what it is told. */
  function rig() {
    const root = temporaryDirectory();
    const paths: WorldPaths = { worlds: join(root, 'worlds'), backups: join(root, 'backups') };
    const dir = join(paths.worlds, ID);
    mkdirSync(join(dir, 'keys'), { recursive: true });
    writeFileSync(join(dir, 'world.json'), JSON.stringify({ db: DB, port: 23_456 }));
    writeFileSync(join(dir, 'keys', 'id_ecdsa.pub'), 'the public key of the world');
    writeFileSync(join(dir, 'owner-token'), OWNER_TOKEN, { mode: 0o600 });
    const told: Named[] = [];
    const opened: Endpoint[] = [];
    const session: OwnerSession = {
      minted: { identity: '44'.repeat(32), token: OWNER_TOKEN },
      createDatabase: async () => undefined,
      upgradeDatabase: async () => undefined,
      syncContent: async () => undefined,
      setAccess: async () => undefined,
      ruleInForce: async () => 'open',
      holdsAdmission: async () => false,
      liveIdentities: async () => [],
      checkAccountFor: async () => false,
      nameWorld: async (db, token, names) => {
        told.push({ db, token, names });
      },
      close: () => undefined,
    };
    const deps: PrepareDeps = {
      files: nodeWorldFiles(),
      tokens: TOKENS,
      module: () => {
        throw new WorldRefusal('no module is needed here');
      },
      nowMs: () => 0,
      session: async (host) => {
        opened.push(host);
        return session;
      },
    };
    return { dir, told, opened, name: () => nameByCertificate(paths, ID, HOST, deps) };
  }

  it("[lpw-17.1] tells the world, as its owner, its certificate's name", async () => {
    const { dir, told, opened, name } = rig();
    await name();
    const fingerprint = certificateFingerprint(readFileSync(certPath(dir), 'utf8'));
    expect(fingerprint).toMatch(FINGERPRINT);
    expect(opened).toEqual([HOST]);
    expect(told).toEqual([{ db: DB, token: OWNER_TOKEN, names: [`spki:${fingerprint}/${DB}`] }]);
  });

  it('[lpw-17.1] sends nothing the second time', async () => {
    const { told, opened, name } = rig();
    await name();
    await name();
    expect(opened).toHaveLength(1);
    expect(told).toHaveLength(1);
  });

  it('[lpw-17.1] rejects and tells nothing without the owner token', async () => {
    const { dir, told, name } = rig();
    rmSync(join(dir, 'owner-token'));
    await expect(name()).rejects.toBeInstanceOf(WorldRefusal);
    expect(told).toEqual([]);
  });

  it('[lpw-17.1] rejects with why the certificate cannot be used, and asks no host', async () => {
    const { dir, opened, name } = rig();
    writeFileSync(join(dir, 'tls'), 'a file');
    const words = refusalOf(() => ensureWorldCert(dir, TOKENS));
    await expect(name()).rejects.toMatchObject({ message: words });
    expect(opened).toEqual([]);
  });

  it("[lpw-48.3] tells further names after the certificate's own", async () => {
    const { dir } = rig();
    const worlds = dirname(dir);
    const told: (readonly string[])[] = [];
    const session: Pick<OwnerSession, 'nameWorld' | 'close'> = {
      nameWorld: async (_db, _token, names) => {
        told.push(names);
      },
      close: () => undefined,
    };
    const deps: PrepareDeps = {
      files: nodeWorldFiles(),
      tokens: TOKENS,
      module: () => {
        throw new WorldRefusal('no module is needed here');
      },
      nowMs: () => 0,
      session: async () => session as OwnerSession,
    };
    const paths: WorldPaths = { worlds, backups: join(dirname(worlds), 'backups') };
    const further = `dns:play.example.org:443/${DB}`;
    await nameByCertificate(paths, ID, HOST, deps, [further]);
    const fingerprint = certificateFingerprint(readFileSync(certPath(dir), 'utf8'));
    expect(told).toEqual([[`spki:${fingerprint}/${DB}`, further]]);
  });
});

describe('readCertificateFile', () => {
  const TEXT = selfSignedCertificate(newKey());

  /** `path` is not read, by a reader that reads the good file beside it. */
  function expectUnread(path: string): void {
    const good = join(dirname(path), 'good.pem');
    writeFileSync(good, TEXT);
    expect(readCertificateFile(good)).toBe(TEXT);
    expect(() => readCertificateFile(path)).toThrow();
  }

  it('[lpw-17.5] reads the text of a file', () => {
    const path = join(temporaryDirectory(), 'cert.pem');
    writeFileSync(path, TEXT);
    expect(readCertificateFile(path)).toBe(TEXT);
  });

  posixIt('[lpw-17.5] reads through a link', () => {
    const target = join(temporaryDirectory(), 'cert1.pem');
    writeFileSync(target, TEXT);
    const link = join(temporaryDirectory(), 'cert.pem');
    symlinkSync(target, link);
    expect(readCertificateFile(link)).toBe(TEXT);
  });

  it('[lpw-17.5] throws for a file that is not there', () => {
    expectUnread(join(temporaryDirectory(), 'cert.pem'));
  });

  it('[lpw-17.5] throws for a directory', () => {
    const path = join(temporaryDirectory(), 'cert.pem');
    mkdirSync(path);
    expectUnread(path);
  });

  it('[lpw-17.5] reads a file of 65536 bytes and throws for one of 65537', () => {
    const path = join(temporaryDirectory(), 'cert.pem');
    writeFileSync(path, TEXT.padEnd(65_536, '\n'));
    expect(readCertificateFile(path)).toBe(TEXT.padEnd(65_536, '\n'));
    writeFileSync(path, TEXT.padEnd(65_537, '\n'));
    expect(() => readCertificateFile(path)).toThrow();
  });

  posixIt(
    '[lpw-17.5] throws for a pipe without waiting on it',
    () => {
      const dir = temporaryDirectory();
      const path = join(dir, 'cert.pem');
      const waited = join(dir, 'waited');
      execFileSync('mkfifo', [path]);
      // A blocked open stops this whole thread, its timers with it: after 2 s another process says
      // so and frees the pipe.
      const script = 'sleep 2; : > "$2"; exec 3<> "$1"; sleep 2';
      const child = spawn('sh', ['-c', script, 'sh', path, waited], { stdio: 'ignore' });
      cleanups.push(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const gone = once(child, 'exit');
        child.kill('SIGKILL');
        await gone;
      });
      expectUnread(path);
      expect(existsSync(waited)).toBe(false);
    },
    10_000,
  );
});

describe('givenCertificate', () => {
  const CERT_AT = '/given/chain.pem';
  const KEY_AT = '/given/private.pem';
  const DAY = Date.UTC(2026, 11, 25);
  const KEY = newKey();
  const CERT = selfSignedCertificate(KEY);
  const OTHER_CERT = selfSignedCertificate(newKey());
  const WORDS = 'hunter2 is the word';

  /** The two files; an absent one cannot be read. */
  interface Files {
    readonly cert?: string;
    readonly key?: string;
  }

  function given({ cert, key }: Files, nowMs = DAY) {
    const read = vi.fn((path: string): string => {
      const text = path === CERT_AT ? cert : path === KEY_AT ? key : undefined;
      if (text === undefined) throw new Error('no such file (test)');
      return text;
    });
    return { read, take: () => givenCertificate(CERT_AT, KEY_AT, { read, nowMs: () => nowMs }) };
  }

  /** Why the files are refused, in a message that holds no line of either. */
  function refused(files: Files, nowMs = DAY): string {
    const message = refusalOf(given(files, nowMs).take);
    const lines = [files.cert, files.key]
      .flatMap((text) => (text ?? '').split('\n'))
      // A PEM's last line may be a few characters that any words hold.
      .filter((line) => line.length >= 8);
    expect(lines.filter((line) => message.includes(line))).toEqual([]);
    return message;
  }

  it('[lpw-17.5] gives the two texts as read, the certificate first and each once', () => {
    const files = { cert: `${CERT}\n\n`, key: `${KEY}\n` };
    const { read, take } = given(files);
    expect(take()).toEqual({ certPem: files.cert, keyPem: files.key });
    expect(read.mock.calls).toEqual([[CERT_AT], [KEY_AT]]);
  });

  it('[lpw-17.5] gives a chain file whole', () => {
    const cert = `${CERT}${OTHER_CERT}`;
    expect(given({ cert, key: KEY }).take()).toEqual({ certPem: cert, keyPem: KEY });
  });

  it('[lpw-17.5] refuses a chain file whose second certificate is the one over the key', () => {
    expect(refused({ cert: `${OTHER_CERT}${CERT}`, key: KEY })).toContain('is not for the key');
  });

  it('[lpw-17.5] refuses a certificate that cannot be read, ahead of the key', () => {
    const message = refused({});
    expect(message).toContain('cannot be read');
    expect(message).toContain(CERT_AT);
    expect(message).not.toContain(KEY_AT);
  });

  it('[lpw-17.5] refuses a key that cannot be read', () => {
    const message = refused({ cert: CERT });
    expect(message).toContain('cannot be read');
    expect(message).toContain(KEY_AT);
  });

  it.each([
    { label: 'nothing', cert: '' },
    { label: 'words', cert: WORDS },
    { label: 'a private key', cert: KEY },
    { label: 'a certificate cut short', cert: CERT.slice(0, 120) },
  ])('[lpw-17.5] refuses a certificate file that holds $label', ({ cert }) => {
    const message = refused({ cert, key: KEY });
    expect(message).toContain('does not hold a PEM certificate');
    expect(message).toContain(CERT_AT);
  });

  it.each([
    { label: 'nothing', keyText: () => '' },
    { label: 'words', keyText: () => WORDS },
    { label: 'a certificate', keyText: () => CERT },
    {
      label: 'the public key',
      keyText: () => createPublicKey(KEY).export({ type: 'spki', format: 'pem' }).toString(),
    },
    {
      label: 'the key, encrypted',
      keyText: () =>
        createPrivateKey(KEY)
          .export({
            type: 'pkcs8',
            format: 'pem',
            cipher: 'aes-256-cbc',
            passphrase: ['fern', 'moss'].join(' '),
          })
          .toString(),
    },
  ])('[lpw-17.5] refuses a key file that holds $label', ({ keyText }) => {
    const message = refused({ cert: CERT, key: keyText() });
    expect(message).toContain('does not hold a private key');
    expect(message).toContain(KEY_AT);
  });

  it.each([
    { label: 'the same kind', curve: 'prime256v1' },
    { label: 'another kind', curve: 'secp384r1' },
  ])('[lpw-17.5] refuses a certificate that is over another key, of $label', ({ curve }) => {
    expect(refused({ cert: CERT, key: newKey(curve) })).toContain('is not for the key');
  });

  // The certificate is valid from the first second of 2020 to the last of 9999.
  it('[lpw-17.5] refuses a certificate past its last second, and not in it', () => {
    const end = Date.UTC(9999, 11, 31, 23, 59, 59);
    const files = { cert: CERT, key: KEY };
    expect(given(files, end).take()).toEqual({ certPem: CERT, keyPem: KEY });
    expect(refused(files, Date.UTC(10_000, 0, 1))).toContain('expired');
  });

  it('[lpw-17.5] refuses a certificate before its first second, and not in it', () => {
    const start = Date.UTC(2020, 0, 1);
    const files = { cert: CERT, key: KEY };
    expect(given(files, start).take()).toEqual({ certPem: CERT, keyPem: KEY });
    expect(refused(files, start - 1)).toContain('not valid before');
  });

  it.each([
    { label: 'certificate', files: {} },
    { label: 'key', files: { cert: CERT } },
  ])('[lpw-17.5] says why the $label file cannot be read', ({ files }) => {
    expect(refused(files)).toMatch(/cannot be read.*no such file \(test\)/s);
  });

  const pkcs8 = (key: KeyObject): string => key.export({ type: 'pkcs8', format: 'pem' }).toString();

  // None of these is the certificate's key either: the kind is what is told.
  it.each([
    { kind: 'x25519', make: () => generateKeyPairSync('x25519').privateKey },
    {
      kind: 'dsa',
      make: () =>
        generateKeyPairSync('dsa', { modulusLength: 1024, divisorLength: 160 }).privateKey,
    },
    {
      kind: 'rsa-pss',
      make: () => generateKeyPairSync('rsa-pss', { modulusLength: 2048 }).privateKey,
    },
    { kind: 'ed25519', make: () => generateKeyPairSync('ed25519').privateKey },
    { kind: 'ed448', make: () => generateKeyPairSync('ed448').privateKey },
    { kind: 'ec secp521r1', make: () => createPrivateKey(newKey('secp521r1')) },
    { kind: 'ec secp256k1', make: () => createPrivateKey(newKey('secp256k1')) },
  ])('[lpw-17.5] refuses a key of the kind $kind, ahead of whose it is', ({ kind, make }) => {
    expect(refused({ cert: CERT, key: pkcs8(make()) })).toBe(
      `the key in ${KEY_AT} is of a kind the game does not connect to (${kind}): give an RSA key, or an EC key on P-256 or P-384`,
    );
  });

  // A kind that serves gets as far as the check of whose key it is.
  it.each([
    { kind: 'RSA', make: () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey },
    { kind: 'EC on P-256', make: () => createPrivateKey(newKey('prime256v1')) },
    { kind: 'EC on P-384', make: () => createPrivateKey(newKey('secp384r1')) },
  ])('[lpw-17.5] does not refuse a key for being of the kind $kind', ({ make }) => {
    expect(refused({ cert: CERT, key: pkcs8(make()) })).toContain('is not for the key');
  });

  /** A certificate's block that holds none. */
  const NO_CERT = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';

  it('[lpw-17.5] refuses a pair that makes no TLS 1.3 server', () => {
    expect(given({ cert: CERT, key: KEY }).take()).toEqual({ certPem: CERT, keyPem: KEY });
    const message = refused({ cert: `${CERT}${NO_CERT}`, key: KEY });
    expect(message).toContain('cannot be served');
    expect(message).toContain(CERT_AT);
  });

  it('[lpw-17.5] says a certificate has expired ahead of that it cannot be served', () => {
    const message = refused({ cert: `${CERT}${NO_CERT}`, key: KEY }, Date.UTC(10_000, 0, 1));
    expect(message).toContain('expired');
    expect(message).not.toContain('cannot be served');
  });

  it('[lpw-17.5] says a certificate is not for the key ahead of that it cannot be served', () => {
    const message = refused({ cert: `${OTHER_CERT}${NO_CERT}`, key: KEY });
    expect(message).toContain('is not for the key');
    expect(message).not.toContain('cannot be served');
  });
});
