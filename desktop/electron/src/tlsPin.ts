// The pin of a friend's server: the fingerprint in its invite is the only thing that decides
// whether this shell takes the server's certificate. The name in the certificate and whoever
// signed it are not read, so a certificate an authority would accept is refused on a mismatch and
// a self-signed one is taken on a match.
//
// Chromium keeps a session's verdict on a certificate for the session's life, and setting another
// proc does not clear it, so a session holds one pin for good: each pin has a session partition
// of its own, and the default session, which every unpinned world uses, has none.
//
// docs/DECISIONS.md "Private servers carry their own encryption".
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
