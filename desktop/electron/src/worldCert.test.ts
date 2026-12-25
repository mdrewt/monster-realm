// A world's key pair and certificate: made once, the same at every later call, repaired only from
// the same key, and refused, never replaced, when the key cannot be used.
import { createHash, createPublicKey, generateKeyPairSync, X509Certificate } from 'node:crypto';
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
import {
  certificateFingerprint,
  ensureWorldCert,
  FINGERPRINT,
  selfSignedCertificate,
  type WorldCert,
  withWorldCert,
} from './worldCert';
import { nodeTokenDeps, type TokenDeps } from './worlds';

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
    answer: (program: string) => string = answers,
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
        return answer(program);
      },
    };
    return { deps, runs, atIcacls };
  }

  it('[lpw-18.1] closes the key file to others while it is still empty, then writes the key', () => {
    const dir = temporaryDirectory();
    const { deps, atIcacls } = windows(dir);
    const { keyPem } = ensureWorldCert(dir, deps);
    expect(atIcacls).toEqual([{ size: 0, besideKey: true, keyExists: false }]);
    expect(readFileSync(keyPath(dir), 'utf8')).toBe(keyPem);
    expect(readdirSync(join(dir, 'tls')).sort()).toEqual(['cert.pem', 'key.pem']);
  });

  it("[lpw-18.1] grants the key file to the user's SID alone", () => {
    const dir = temporaryDirectory();
    const { deps, runs } = windows(dir);
    ensureWorldCert(dir, deps);
    expect(runs.map(({ program }) => program)).toEqual(['whoami', 'icacls']);
    expect(runs[0].args).toEqual(['/user', '/fo', 'csv', '/nh']);
    expect(runs[1].args.slice(1)).toEqual(['/inheritance:r', '/grant:r', `*${SID}:F`]);
  });

  it('[lpw-18.1] gives the key to no command', () => {
    const dir = temporaryDirectory();
    const { deps, runs } = windows(dir);
    const { keyPem } = ensureWorldCert(dir, deps);
    expect(runs).toHaveLength(2);
    for (const { args } of runs) expectNoKey(args.join('\n'), keyPem);
  });

  it.each([
    'whoami',
    'icacls',
  ])('[lpw-18.1] keeps no key when %s fails, and makes the pair at the next call', (failing) => {
    const dir = temporaryDirectory();
    const { deps } = windows(dir, (program) => {
      if (program === failing) throw new Error('Access is denied.');
      return answers(program);
    });
    refusalOf(() => ensureWorldCert(dir, deps));
    expect(Object.values(tree(dir)).filter((entry) => !entry.startsWith('directory'))).toEqual([]);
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
