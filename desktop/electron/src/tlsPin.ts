// The pin of a friend's server: the fingerprint in its invite is the only thing that decides
// whether this shell takes the server's certificate. The name in the certificate and whoever
// signed it are not read, so a certificate an authority would accept is refused on a mismatch and
// a self-signed one is taken on a match.
//
// Chromium keeps a session's verdict on a certificate for the session's life, and setting another
// proc does not clear it, so a session holds one pin for good: each pin has a session partition
// of its own, and the default session, which every unpinned world uses, has none.
//
// The shell's own request to a pinned server (`pinnedPost`) goes from Node, not through a
// session: it checks the certificate against the pin itself, before it writes anything.
//
// docs/DECISIONS.md "Private servers carry their own encryption".
import * as http from 'node:http';
import { isIP } from 'node:net';
import * as tls from 'node:tls';
import { certificateFingerprint, FINGERPRINT } from './worldCert';

export const PIN_REFUSED = "the server's certificate does not match the fingerprint in its invite";
/** Chromium's `ERR_CERT_INVALID`: what a refused pin answers. */
export const CERT_REFUSED = -207;

/** The session partition of the pin `fingerprint`, kept on disk. Throws for anything but a
 *  fingerprint. */
export function pinPartition(fingerprint: string): string {
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) {
    throw new Error('not a certificate fingerprint');
  }
  return `persist:mr-pin-${fingerprint}`;
}

/** 0 when `pin` is a fingerprint and exactly the fingerprint of the certificate in
 *  `certificatePem`; `CERT_REFUSED` for everything else: an empty pin, part of one, another
 *  spelling of the same digest, a certificate that cannot be read. */
export function pinVerdict(pin: string, certificatePem: string): 0 | typeof CERT_REFUSED {
  if (typeof pin !== 'string' || !FINGERPRINT.test(pin)) return CERT_REFUSED;
  return certificateFingerprint(certificatePem) === pin ? 0 : CERT_REFUSED;
}

export interface PinnableSession {
  setCertificateVerifyProc(
    proc: (
      request: { readonly certificate: { readonly data: string } },
      callback: (verdict: number) => void,
    ) => void,
  ): void;
}

/** Give `session` its pin: every TLS connection it makes is decided by `pinVerdict` on the
 *  server's own certificate, and by nothing Chromium found out about it. */
export function pinSession(session: PinnableSession, pin: string): void {
  session.setCertificateVerifyProc((request, callback) => {
    callback(pinVerdict(pin, request.certificate.data));
  });
}

export type PinFetch = (
  url: string,
  init: {
    readonly signal: AbortSignal;
    readonly redirect: 'error';
    readonly cache: 'no-store';
    readonly credentials: 'omit';
  },
) => Promise<unknown>;

/** Whether the server at `uri` (a `wss:` address) has the certificate `fetch`'s session is
 *  pinned to: asks `https://<its authority>/v1/ping` and answers `'refused'` when that fails on
 *  the certificate (the rejection's message holds `ERR_CERT_`), `'ok'` for any answer, and
 *  `'unreachable'` for any other failure or after `timeoutMs`. A page's WebSocket fails the same
 *  way for a refused certificate and a server that is away; this tells them apart. */
export async function pinCheck(
  fetch: PinFetch,
  uri: string,
  timeoutMs: number,
): Promise<'ok' | 'refused' | 'unreachable'> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  try {
    const asked = fetch(`https://${new URL(uri).host}/v1/ping`, {
      signal: stop.signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    });
    const gaveUp = new Promise<never>((_resolve, reject) => {
      stop.signal.addEventListener('abort', () => reject(new Error('no answer in time')));
    });
    await Promise.race([asked, gaveUp]);
    return 'ok';
  } catch (error) {
    return error instanceof Error && error.message.includes('ERR_CERT_')
      ? 'refused'
      : 'unreachable';
  } finally {
    clearTimeout(timer);
    // An answer that came is not read: the request ends here either way.
    stop.abort();
  }
}

/** Whether `url`, a request a pinned session made, went to the server of the world at `uri`. */
export function toPinnedServer(url: string, uri: string): boolean {
  try {
    return new URL(url).host === new URL(uri).host;
  } catch {
    return false;
  }
}

/** `POST https://<authority of uri><path>` from Node with `headers` and `body`, to a server whose
 *  certificate has exactly the fingerprint `pin`: TLS 1.3, the certificate checked by `pinVerdict`
 *  after the handshake and before any HTTP byte is written. Rejects with an Error whose message is
 *  `PIN_REFUSED` on any other certificate (nothing was sent); rejects for a `uri` that is not
 *  `wss:`, when the exchange is not over within `limits.timeoutMs`, and when the answer's body is
 *  over `limits.maxBytes`. */
export function pinnedPost(
  uri: string,
  path: string,
  pin: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  limits: { readonly timeoutMs: number; readonly maxBytes: number },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(uri);
    if (url.protocol !== 'wss:') throw new Error('not a wss: address');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const socket = tls.connect({
      host,
      port: url.port === '' ? 443 : Number(url.port),
      minVersion: 'TLSv1.3',
      // The pin decides, below: the name in the certificate and its signer are not read.
      rejectUnauthorized: false,
      ...(isIP(host) === 0 ? { servername: host } : {}),
    });
    const fail = (error: Error): void => {
      clearTimeout(late);
      socket.destroy();
      reject(error);
    };
    const late = setTimeout(() => fail(new Error('no answer in time')), limits.timeoutMs);
    socket.on('error', fail);
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerX509Certificate();
      if (certificate === undefined || pinVerdict(pin, certificate.toString()) !== 0) {
        fail(new Error(PIN_REFUSED));
        return;
      }
      const sent = Buffer.from(body);
      const request = http.request({
        // With a connection given and no agent named, Node uses this socket and no other.
        createConnection: () => socket,
        method: 'POST',
        path,
        headers: { ...headers, Host: url.host, 'Content-Length': sent.length },
      });
      request.on('error', fail);
      request.on('response', (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('error', fail);
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limits.maxBytes) fail(new Error('the answer is too large'));
          else chunks.push(chunk);
        });
        response.on('end', () => {
          clearTimeout(late);
          socket.destroy();
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
        });
      });
      request.end(sent);
    });
  });
}
