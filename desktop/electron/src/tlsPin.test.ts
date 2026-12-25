// The shell's pin: which certificate a pinned connection takes, what the session's proc answers,
// and the check that tells a refused certificate from a server that is away.
import { generateKeyPairSync } from 'node:crypto';
import type * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CERT_REFUSED,
  PIN_REFUSED,
  type PinFetch,
  type PinnableSession,
  pinCheck,
  pinnedPost,
  pinPartition,
  pinSession,
  pinVerdict,
  toPinnedServer,
} from './tlsPin';
import { certificateFingerprint, selfSignedCertificate } from './worldCert';

const URI = 'wss://h.example:24000';
const TIMEOUT_MS = 5_000;

function newCertificate(): { pem: string; pin: string } {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = selfSignedCertificate(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const pin = certificateFingerprint(pem);
  if (pin === undefined) throw new Error('the certificate has no fingerprint');
  return { pem, pin };
}

const SERVER = newCertificate();
const OTHER = newCertificate();
const DIGEST = Buffer.from(SERVER.pin, 'hex');

describe('pinVerdict', () => {
  it("[lpw-18.3] takes the certificate whose fingerprint is exactly the pin's", () => {
    expect(pinVerdict(SERVER.pin, SERVER.pem)).toBe(0);
  });

  it("[lpw-18.3] refuses another key's certificate with Chromium's certificate error", () => {
    expect(CERT_REFUSED).toBe(-207);
    expect(pinVerdict(SERVER.pin, OTHER.pem)).toBe(CERT_REFUSED);
  });

  it.each([
    { label: 'of the first 63 characters', pin: SERVER.pin.slice(0, 63) },
    { label: 'with one more character', pin: `${SERVER.pin}0` },
    { label: 'in upper case', pin: SERVER.pin.toUpperCase() },
    { label: 'in base64', pin: DIGEST.toString('base64') },
    { label: 'in base64url', pin: DIGEST.toString('base64url') },
    { label: 'with a line break after it', pin: `${SERVER.pin}\n` },
    { label: 'with a space after it', pin: `${SERVER.pin} ` },
  ])('[lpw-18.3] refuses the right certificate for its pin $label', ({ pin }) => {
    expect(pinVerdict(pin, SERVER.pem)).toBe(CERT_REFUSED);
  });

  it.each([
    { label: 'nothing', pem: '' },
    { label: 'words', pem: 'not a certificate' },
    { label: 'a certificate cut short', pem: SERVER.pem.slice(0, 120) },
  ])('[lpw-18.3] refuses $label in the place of a certificate', ({ pem }) => {
    expect(pinVerdict(SERVER.pin, pem)).toBe(CERT_REFUSED);
    expect(pinVerdict('', pem)).toBe(CERT_REFUSED);
  });
});

describe('pinSession', () => {
  type Proc = Parameters<PinnableSession['setCertificateVerifyProc']>[0];

  /** What the proc installed for the server's pin answers for `request`. */
  function answersFor(request: Parameters<Proc>[0]): number[] {
    const procs: Proc[] = [];
    pinSession({ setCertificateVerifyProc: (proc) => procs.push(proc) }, SERVER.pin);
    expect(procs).toHaveLength(1);
    const answers: number[] = [];
    procs[0](request, (verdict) => {
      answers.push(verdict);
    });
    return answers;
  }

  it('[lpw-18.3] refuses a mismatch even when a certificate authority would accept it', () => {
    const request = {
      hostname: 'h.example',
      certificate: { data: OTHER.pem },
      verificationResult: 'net::OK',
      errorCode: 0,
      isIssuedByKnownRoot: true,
    };
    expect(answersFor(request)).toEqual([CERT_REFUSED]);
  });

  it('[lpw-18.3] takes the pinned certificate that no authority signed', () => {
    const request = {
      hostname: 'h.example',
      certificate: { data: SERVER.pem },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
      isIssuedByKnownRoot: false,
    };
    expect(answersFor(request)).toEqual([0]);
  });
});

describe('pinPartition', () => {
  it('[lpw-18.3] names a kept partition by the whole pin', () => {
    expect(pinPartition(SERVER.pin)).toBe(`persist:mr-pin-${SERVER.pin}`);
  });

  it.each([
    { label: 'of 63 characters', pin: SERVER.pin.slice(1) },
    { label: 'of 65 characters', pin: `${SERVER.pin}0` },
    { label: 'in upper case', pin: SERVER.pin.toUpperCase() },
    { label: 'that is not hex', pin: 'g'.repeat(64) },
    { label: 'with a line break after it', pin: `${SERVER.pin}\n` },
  ])('[lpw-18.3] throws for a pin $label', ({ pin }) => {
    expect(() => pinPartition(pin)).toThrow();
  });
});

describe('an empty pin', () => {
  it('[lpw-18.3] accepts no certificate and names no partition', () => {
    expect(pinVerdict('', SERVER.pem)).toBe(CERT_REFUSED);
    expect(() => pinPartition('')).toThrow();
  });
});

describe('pinCheck', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { uri: 'wss://h.example:24000', url: 'https://h.example:24000/v1/ping' },
    { uri: 'wss://h.example:24000/', url: 'https://h.example:24000/v1/ping' },
    { uri: 'wss://h.example', url: 'https://h.example/v1/ping' },
  ])('[lpw-18.3] asks $url for the world at $uri, once', async ({ uri, url }) => {
    const fetch = vi.fn<PinFetch>(async () => undefined);
    await pinCheck(fetch, uri, TIMEOUT_MS);
    expect(fetch.mock.calls.map(([asked]) => asked)).toEqual([url]);
  });

  it('[lpw-18.3] follows no redirect, reads no cache and sends no credentials', async () => {
    const fetch = vi.fn<PinFetch>(async () => undefined);
    await pinCheck(fetch, URI, TIMEOUT_MS);
    expect(fetch.mock.calls[0]?.[1]).toEqual({
      signal: expect.any(AbortSignal),
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    });
  });

  it.each([
    'net::ERR_CERT_INVALID',
    'net::ERR_CERT_AUTHORITY_INVALID',
    'Failed to fetch: ERR_CERT_AUTHORITY_INVALID (test)',
  ])('[lpw-18.3] answers refused when the fetch rejects with %s', async (message) => {
    const fetch: PinFetch = () => Promise.reject(new Error(message));
    await expect(pinCheck(fetch, URI, TIMEOUT_MS)).resolves.toBe('refused');
  });

  it.each([
    { label: 'a 200', answer: new Response('ok') },
    { label: 'a 403', answer: new Response('', { status: 403 }) },
    { label: 'nothing', answer: undefined },
  ])('[lpw-18.3] answers ok when the fetch resolves with $label', async ({ answer }) => {
    await expect(pinCheck(async () => answer, URI, TIMEOUT_MS)).resolves.toBe('ok');
  });

  it.each([
    { label: 'a refused connection', reason: new Error('net::ERR_CONNECTION_REFUSED') },
    { label: 'nothing', reason: undefined },
    { label: 'null', reason: null },
    { label: 'text', reason: 'away' },
  ])('[lpw-18.3] answers unreachable when the fetch rejects with $label', async ({ reason }) => {
    const fetch: PinFetch = () => Promise.reject(reason);
    await expect(pinCheck(fetch, URI, TIMEOUT_MS)).resolves.toBe('unreachable');
  });

  it('[lpw-18.3] answers unreachable when the fetch itself throws', async () => {
    const fetch: PinFetch = () => {
      throw new Error('the session is gone (test)');
    };
    await expect(pinCheck(fetch, URI, TIMEOUT_MS)).resolves.toBe('unreachable');
  });

  it('[lpw-18.3] gives up on a fetch that never settles, and aborts it', async () => {
    const fetch = vi.fn<PinFetch>(() => new Promise(() => undefined));
    let answer: string | undefined;
    void pinCheck(fetch, URI, TIMEOUT_MS).then((verdict) => {
      answer = verdict;
    });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    const signal = fetch.mock.calls[0]?.[1].signal;
    expect(answer).toBeUndefined();
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe('unreachable');
    expect(signal?.aborted).toBe(true);
  });

  it.each([
    '',
    'not a url',
    'wss://',
  ])('[lpw-18.3] answers unreachable for the address "%s" and asks nobody', async (uri) => {
    const fetch = vi.fn<PinFetch>(async () => undefined);
    await expect(pinCheck(fetch, uri, TIMEOUT_MS)).resolves.toBe('unreachable');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each<{ verdict: string; answer: () => Promise<unknown> }>([
    { verdict: 'ok', answer: () => Promise.resolve(undefined) },
    {
      verdict: 'refused',
      answer: () => Promise.reject(new Error('net::ERR_CERT_INVALID')),
    },
    {
      verdict: 'unreachable',
      answer: () => Promise.reject(new Error('net::ERR_CONNECTION_REFUSED')),
    },
  ])('[lpw-18.3] ends its request once the verdict is $verdict', async ({ verdict, answer }) => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = vi.fn<PinFetch>(() => released.then(answer));
    const check = pinCheck(fetch, URI, TIMEOUT_MS);
    const signal = fetch.mock.calls[0]?.[1].signal;
    expect(signal?.aborted).toBe(false);
    release();
    expect(await check).toBe(verdict);
    expect(signal?.aborted).toBe(true);
  });
});

describe('toPinnedServer', () => {
  const SERVER_URI = 'wss://a.example:4443';

  it.each([
    { url: 'wss://a.example:4443/v1/database/x/subscribe' },
    { url: 'https://a.example:4443/v1/ping' },
  ])('[lpw-18.3] takes $url as a request to the server', ({ url }) => {
    expect(toPinnedServer(url, SERVER_URI)).toBe(true);
  });

  it.each([
    { label: 'another port', url: 'wss://a.example:4444/', uri: SERVER_URI },
    { label: 'the default port', url: 'wss://a.example/', uri: SERVER_URI },
    { label: 'another hostname', url: 'wss://b.example:4443/', uri: SERVER_URI },
    { label: 'a longer hostname', url: 'wss://a.example.evil.test:4443/', uri: SERVER_URI },
    { label: 'a hostname with a prefix', url: 'wss://xa.example:4443/', uri: SERVER_URI },
    { label: 'an empty url', url: '', uri: SERVER_URI },
    { label: 'a url that is a word', url: 'x', uri: SERVER_URI },
    { label: 'an empty address', url: SERVER_URI, uri: '' },
    { label: 'an address that is a word', url: SERVER_URI, uri: 'x' },
    { label: 'the same word twice', url: 'x', uri: 'x' },
  ])('[lpw-18.3] does not take $label', ({ url, uri }) => {
    expect(toPinnedServer(url, uri)).toBe(false);
  });
});

describe('pinnedPost', () => {
  const PATH = '/v1/door';
  const LIMITS = { timeoutMs: 4_000, maxBytes: 100 };
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  interface Asked {
    readonly method: string | undefined;
    readonly url: string | undefined;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: string;
  }

  const listen = (server: net.Server): Promise<number> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as net.AddressInfo).port);
      });
    });

  /** A real server with a certificate of its own; `asked` holds every request that reached it. */
  async function serve(
    answer: (response: http.ServerResponse) => void,
    options: https.ServerOptions = {},
  ): Promise<{ authority: string; uri: string; pin: string; asked: Asked[] }> {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const cert = selfSignedCertificate(key);
    const asked: Asked[] = [];
    const server = https.createServer({ key, cert, ...options }, (request, response) => {
      const { method, url, headers } = request;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      request.on('end', () => {
        asked.push({ method, url, headers, body: Buffer.concat(chunks).toString() });
        answer(response);
      });
    });
    const authority = `127.0.0.1:${await listen(server)}`;
    cleanups.push(async () => {
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeAllConnections();
      await closed;
    });
    const pin = certificateFingerprint(cert) ?? '';
    return { authority, uri: `wss://${authority}`, pin, asked };
  }

  const refuse = (response: http.ServerResponse): void => {
    response.writeHead(403).end('{"error":"x"}');
  };

  it('[lpw-14.10] posts to the pinned server and gives its status and body', async () => {
    const { uri, pin, asked } = await serve(refuse);
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer a.b.c' };
    const answer = await pinnedPost(uri, PATH, pin, headers, '{"a":1}', LIMITS);
    expect(answer).toEqual({ status: 403, body: '{"error":"x"}' });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ method: 'POST', url: PATH, body: '{"a":1}' });
    expect(asked[0]?.headers).toMatchObject({
      'content-type': 'application/json',
      authorization: 'Bearer a.b.c',
    });
  });

  it('[lpw-14.10] sends nothing to a server with another certificate', async () => {
    const { uri, pin, asked } = await serve(refuse);
    await expect(pinnedPost(uri, PATH, OTHER.pin, {}, 'secret', LIMITS)).rejects.toMatchObject({
      message: PIN_REFUSED,
    });
    // A whole later exchange: a request the refused one had sent would be here by now.
    await pinnedPost(uri, PATH, pin, {}, 'later', LIMITS);
    expect(asked.map(({ body }) => body)).toEqual(['later']);
  });

  it('[lpw-14.10] speaks no TLS older than 1.3', async () => {
    const { uri, pin, asked } = await serve(refuse, { maxVersion: 'TLSv1.2' });
    await expect(pinnedPost(uri, PATH, pin, {}, '', LIMITS)).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  it.each(['ws:', 'https:', 'http:'])('[lpw-14.10] posts to no %s address', async (scheme) => {
    const { authority, uri, pin, asked } = await serve(refuse);
    await expect(
      pinnedPost(`${scheme}//${authority}`, PATH, pin, {}, 'no', LIMITS),
    ).rejects.toThrow();
    await pinnedPost(uri, PATH, pin, {}, 'later', LIMITS);
    expect(asked.map(({ body }) => body)).toEqual(['later']);
  });

  it('[lpw-14.10] takes an answer of the largest size and refuses one byte more', async () => {
    let size = LIMITS.maxBytes;
    const { uri, pin } = await serve((response) => {
      response.end('x'.repeat(size));
    });
    const largest = await pinnedPost(uri, PATH, pin, {}, '', LIMITS);
    expect(largest.body).toBe('x'.repeat(size));
    size += 1;
    await expect(pinnedPost(uri, PATH, pin, {}, '', LIMITS)).rejects.toThrow();
  });

  it('[lpw-14.10] gives up on a server that never answers', async () => {
    const { uri, pin } = await serve(() => undefined);
    const answer = pinnedPost(uri, PATH, pin, {}, '', { ...LIMITS, timeoutMs: 300 });
    await expect(answer).rejects.toThrow();
  });

  it('[lpw-14.10] gives up on a server that never shakes hands', async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.resume();
      sockets.push(socket);
    });
    const port = await listen(server);
    cleanups.push(async () => {
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      for (const socket of sockets) socket.destroy();
      await closed;
    });
    const uri = `wss://127.0.0.1:${port}`;
    const answer = pinnedPost(uri, PATH, SERVER.pin, {}, '', { ...LIMITS, timeoutMs: 300 });
    await expect(answer).rejects.toThrow();
    expect(sockets).toHaveLength(1);
  });
});
