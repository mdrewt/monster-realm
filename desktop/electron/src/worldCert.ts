// A world's own TLS identity: an EC P-256 key and a self-signed certificate over it, in
// `<world>/tls/key.pem` (for the user alone, as the owner token is) and `<world>/tls/cert.pem`.
// A friend's invite carries the SHA-256 of the certificate's public key, and their shell accepts
// this server by that and nothing else, so the key is made once and never replaced: a key that
// cannot be used is refused, and a certificate that is missing or damaged is written again over
// the same key. The pair lives beside the world's data, not in it, so the copy an upgrade makes
// never holds the key and a restore leaves the pair as it was.
//
// docs/DECISIONS.md "Private servers carry their own encryption".
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { messageOf, type OpenSteps, WorldRefusal } from './host';
import type { Endpoint } from './hostGate';
import {
  type KeptFile,
  keptFileRefusal,
  nameWorld,
  type PrepareDeps,
  readForUserAlone,
  recordOf,
  type TokenDeps,
  type WorldPaths,
  writeForUserAlone,
  writeWholeSync,
} from './worlds';

/** A certificate's fingerprint as an invite prints it: the SHA-256 of its SubjectPublicKeyInfo. */
export const FINGERPRINT = /^[0-9a-f]{64}$/;

export interface WorldCert {
  readonly certPem: string;
  readonly keyPem: string;
  readonly fingerprint: string;
}

const KEY: KeptFile = { name: 'key.pem', called: 'certificate key', a: 'a key', maxBytes: 8192 };

const spkiFingerprint = (publicKey: KeyObject): string =>
  createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');

/** The fingerprint of a PEM certificate, or `undefined` when `certPem` is not one. */
export function certificateFingerprint(certPem: string): string | undefined {
  try {
    return spkiFingerprint(new X509Certificate(certPem).publicKey);
  } catch {
    return undefined;
  }
}

// --- DER, as much as one certificate and one request for one (./acme) need ------------------

export function tlv(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const { length } = body;
  const size =
    length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

export const sequence = (...parts: readonly Uint8Array[]): Buffer => tlv(0x30, ...parts);
/** `ecdsa-with-SHA256` (1.2.840.10045.4.3.2). */
export const ECDSA_SHA256 = sequence(tlv(0x06, Buffer.from('2a8648ce3d040302', 'hex')));
/** One `commonName` (2.5.4.3): the subject and, the certificate being its own, the issuer. */
const NAME = sequence(
  tlv(
    0x31,
    sequence(
      tlv(0x06, Buffer.from('550403', 'hex')),
      tlv(0x0c, Buffer.from('Monster Realm world')),
    ),
  ),
);
/** From 2020 to the last second DER can write: a pin is ended by removing the world or its
 *  invite, never by a date. */
const VALIDITY = sequence(
  tlv(0x17, Buffer.from('200101000000Z')),
  tlv(0x18, Buffer.from('99991231235959Z')),
);

function certificateOver(privateKey: KeyObject): string {
  const serial = randomBytes(16);
  // A positive INTEGER with no leading zero byte.
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const body = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    ECDSA_SHA256,
    NAME,
    VALIDITY,
    NAME,
    createPublicKey(privateKey).export({ type: 'spki', format: 'der' }),
  );
  const signature = tlv(0x03, Buffer.from([0]), sign('sha256', body, privateKey));
  const lines =
    sequence(body, ECDSA_SHA256, signature)
      .toString('base64')
      .match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** The private key in `keyPem` when it is an EC P-256 one. */
export function p256Key(keyPem: string): KeyObject | undefined {
  try {
    const key = createPrivateKey(keyPem);
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
      ? key
      : undefined;
  } catch {
    return undefined;
  }
}

/** A self-signed X.509 v3 certificate (PEM) over the EC P-256 private key in `keyPem` (PEM).
 *  Throws when `keyPem` is not such a key. */
export function selfSignedCertificate(keyPem: string): string {
  const key = p256Key(keyPem);
  if (key === undefined) throw new Error('not an EC P-256 private key');
  return certificateOver(key);
}

/** The key pair and certificate of the world in `dir`, made when the world has neither.
 *
 *  The key is read by the owner token's rules (a plain file, not a link, this user's, closed to
 *  everyone else, at most 8 KiB) and must be an EC P-256 private key. A certificate that is
 *  missing, unreadable or over another key is written again over the key that is there, which
 *  changes its bytes and not its fingerprint. Throws a `WorldRefusal`, quoting no file and
 *  changing none, when the key cannot be used, when there is a certificate and no key (a new key
 *  would end every invite already given out), or when `tls` is not a real directory. */
export function ensureWorldCert(dir: string, deps: TokenDeps): WorldCert {
  try {
    return ensured(join(dir, 'tls'), deps);
  } catch (error) {
    throw error instanceof WorldRefusal
      ? error
      : keptFileRefusal(KEY, 'its directory cannot be read or written');
  }
}

function ensured(tls: string, deps: TokenDeps): WorldCert {
  let there = true;
  try {
    if (!lstatSync(tls).isDirectory()) throw keptFileRefusal(KEY, 'tls is not a directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    there = false;
  }
  const certPath = join(tls, 'cert.pem');
  const stored = there ? readForUserAlone(tls, KEY, deps) : undefined;
  if (stored === undefined) {
    if (there && lstatSync(certPath, { throwIfNoEntry: false }) !== undefined) {
      throw keptFileRefusal(KEY, 'the file is gone, and its certificate is still there');
    }
    if (!there) {
      mkdirSync(tls, { mode: 0o700 });
      chmodSync(tls, 0o700);
    }
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    writeForUserAlone(tls, KEY, keyPem, deps);
    const certPem = certificateOver(privateKey);
    writeWholeSync(certPath, certPem);
    return { certPem, keyPem, fingerprint: spkiFingerprint(createPublicKey(privateKey)) };
  }
  const key = p256Key(stored);
  if (key === undefined) throw keptFileRefusal(KEY, 'it is not a key');
  const fingerprint = spkiFingerprint(createPublicKey(key));
  let certPem = recordOf(certPath);
  if (certPem === undefined || certificateFingerprint(certPem) !== fingerprint) {
    certPem = certificateOver(key);
    writeWholeSync(certPath, certPem);
  }
  return { certPem, keyPem: stored, fingerprint };
}

/** `steps` with the world's key pair and certificate made, when it has none, before its host
 *  starts. A refusal of `ensureWorldCert` goes to `report` and the open goes on: the certificate
 *  serves friends, and a fault in it must not keep a player out of their own world. */
export function withWorldCert(
  dir: string,
  steps: OpenSteps,
  deps: TokenDeps,
  report: (message: string) => void,
): OpenSteps {
  return {
    ...steps,
    beforeHost: async () => {
      try {
        ensureWorldCert(dir, deps);
      } catch (error) {
        if (!(error instanceof WorldRefusal)) throw error;
        report(error.message);
      }
      await steps.beforeHost?.();
    },
  };
}

/** Tell the listed world `id` the name its own certificate gives it and each name in `more`
 *  (./worlds `nameWorld`), the certificate made when the world has none. Rejects with the refusal
 *  of ./worldCert, ./worlds or ./publish, none of which holds a key or a token. */
export async function nameByCertificate(
  paths: WorldPaths,
  id: string,
  host: Endpoint,
  deps: PrepareDeps,
  more: readonly string[] = [],
): Promise<void> {
  const { fingerprint } = ensureWorldCert(join(paths.worlds, id), deps.tokens);
  await nameWorld(paths, id, host, fingerprint, deps, more);
}

/** More than a certificate chain or a key file holds. */
const GIVEN_MAX_BYTES = 65_536;

/** The text of the certificate or key file a host named at `path`, a link followed. Throws
 *  unless it is a regular file of at most 64 KiB; opened without waiting, so a pipe put there
 *  holds nothing up. */
export function readCertificateFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error('not a regular file');
    if (opened.size > GIVEN_MAX_BYTES) throw new Error('larger than 64 KiB');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The curves of the EC keys every client of the game connects to; of the other kinds of key, it
 *  is an RSA key alone. A TLS 1.3 server signs with more (an RSA-PSS key, Ed25519, P-521), and
 *  the shells' web views offer no signature for those. */
const CLIENT_CURVES: ReadonlySet<string | undefined> = new Set(['prime256v1', 'secp384r1']);

/** The kind of `key` when a client of the game cannot connect to a server that signs with it. */
function unservedKind(key: KeyObject): string | undefined {
  const kind = key.asymmetricKeyType;
  if (kind === 'rsa') return undefined;
  if (kind !== 'ec') return String(kind);
  const curve = key.asymmetricKeyDetails?.namedCurve;
  return CLIENT_CURVES.has(curve) ? undefined : `ec ${curve}`;
}

/** The certificate and key a host gave by path, to serve in place of the world's own: each file
 *  read once through `read`, and returned as read (a chain file whole). Throws a `WorldRefusal`
 *  that quotes neither file when one cannot be read, the first is not a PEM certificate, the
 *  second is not a private key that loads with no passphrase, the key is neither an RSA key nor
 *  an EC key on P-256 or P-384 (the kinds the game's clients connect to), the first certificate
 *  of the file is not over that key, `nowMs()` (the wall clock) is outside that certificate's
 *  dates, or the two make no TLS 1.3 server (a key too short, a chain that cannot be parsed). No
 *  name is checked: the host says which name friends dial. */
export function givenCertificate(
  certPath: string,
  keyPath: string,
  deps: { read(path: string): string; nowMs(): number },
): { readonly certPem: string; readonly keyPem: string } {
  const textAt = (path: string): string => {
    try {
      return deps.read(path);
    } catch (error) {
      throw new WorldRefusal(`${path} cannot be read (${messageOf(error)})`);
    }
  };
  const certPem = textAt(certPath);
  const keyPem = textAt(keyPath);
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(certPem);
  } catch {
    throw new WorldRefusal(`${certPath} does not hold a PEM certificate`);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(keyPem);
  } catch {
    throw new WorldRefusal(
      `${keyPath} does not hold a private key that can be used without a passphrase`,
    );
  }
  const unserved = unservedKind(key);
  if (unserved !== undefined) {
    throw new WorldRefusal(
      `the key in ${keyPath} is of a kind the game does not connect to (${unserved}): give an RSA key, or an EC key on P-256 or P-384`,
    );
  }
  let pair = false;
  try {
    pair = certificate.checkPrivateKey(key);
  } catch {
    // A key of a kind the certificate cannot be checked against is not its key.
  }
  if (!pair)
    throw new WorldRefusal(`the certificate in ${certPath} is not for the key in ${keyPath}`);
  const now = deps.nowMs();
  if (certificate.validToDate.getTime() < now) {
    throw new WorldRefusal(`the certificate in ${certPath} has expired`);
  }
  if (certificate.validFromDate.getTime() > now) {
    throw new WorldRefusal(`the certificate in ${certPath} is not valid before a later day`);
  }
  try {
    // The listener's own settings (./hostGate `listenBeyond`): what it would refuse is refused
    // here, before anything starts.
    createSecureContext({ cert: certPem, key: keyPem, minVersion: 'TLSv1.3' });
  } catch (error) {
    throw new WorldRefusal(
      `the certificate in ${certPath} and its key cannot be served (${messageOf(error)})`,
    );
  }
  return { certPem, keyPem };
}
