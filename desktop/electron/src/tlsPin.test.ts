// The shell's pin: which certificate a pinned connection takes, what the session's proc answers,
// and the check that tells a refused certificate from a server that is away.
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CERT_REFUSED,
  type PinFetch,
  type PinnableSession,
  pinCheck,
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

describe('a world with no pin', () => {
  it('[lpw-18.5] gets no verdict and no partition from the pin', () => {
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
