// net/hostAccess.test.ts — the five stateless host helpers, and the storage keys the three
// callers (authToken, claimCode, oidc) derive through them.
//
// PURE NODE UNIT TEST: every host is a plain object, class instance or Proxy built here. No DOM,
// no real storage, no real crypto. Ambient globals are replaced by recording traps where a test
// proves they are never reached.
//
// NO `new RegExp(...)` anywhere (Semgrep `detect-non-literal-regexp`, banned repo-wide).

import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTH_KIND_KEY_PREFIX, authKindStorageKey, createAuthTokenGate } from './authToken';
import { CLAIM_CODE_KEY_PREFIX, claimCode, claimCodeStorageKey } from './claimCode';
import { drawRandomBytes, storageKeys, storageMethod, targetKey, toLowerHex } from './hostAccess';
import { createOidcClient, OIDC_FLOW_KEY_PREFIX, oidcFlowStorageKey } from './oidc';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AREAS = ['sessionStorage', 'localStorage'] as const;
const METHOD_NAMES = ['getItem', 'setItem', 'removeItem'] as const;

interface StorageCall {
  readonly method: string;
  readonly args: readonly string[];
}

/** A storage over a private Map: every method depends on `this` being the instance. */
class MapStorage {
  readonly #map = new Map<string, string>();
  readonly #calls: StorageCall[] = [];

  get calls(): readonly StorageCall[] {
    return this.#calls;
  }

  getItem(key: string): string | null {
    this.#calls.push({ method: 'getItem', args: [key] });
    return this.#map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#calls.push({ method: 'setItem', args: [key, value] });
    this.#map.set(key, value);
  }

  removeItem(key: string): void {
    this.#calls.push({ method: 'removeItem', args: [key] });
    this.#map.delete(key);
  }
}

/** A storage whose three methods each answer a tag naming the area and the method. */
function taggedArea(areaTag: string): Record<string, () => string> {
  return {
    getItem: () => `${areaTag}.getItem`,
    setItem: () => `${areaTag}.setItem`,
    removeItem: () => `${areaTag}.removeItem`,
  };
}

/** A crypto whose `getRandomValues` depends on `this` and fills a known pattern. */
class PatternCrypto {
  readonly received: Uint8Array[] = [];

  getRandomValues(bytes: Uint8Array): Uint8Array {
    this.received.push(bytes);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = patternByte(i);
    return bytes;
  }
}

function patternByte(i: number): number {
  return (i * 37 + 5) & 0xff;
}

function pattern(n: number): Uint8Array {
  return Uint8Array.from({ length: n }, (_, i) => patternByte(i));
}

/** A fill that needs no `this`: a mutant that accepts a wrong-shaped crypto would get bytes. */
function fillOnes(bytes: Uint8Array): Uint8Array {
  bytes.fill(1);
  return bytes;
}

function blocked(): never {
  throw new Error('blocked');
}

function throwingProxy(): object {
  return new Proxy({}, { get: () => blocked() });
}

function thrownBy(f: () => unknown): unknown {
  try {
    f();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** True iff `s` holds no lone surrogate (lib ES2022 has no `String.prototype.isWellFormed`). */
function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const wellFormedString = fc
  .oneof(fc.string(), fc.string({ unit: 'binary' }))
  .filter((s) => isWellFormed(s));

const LONE_HIGH_SURROGATE = String.fromCharCode(0xd800);
const LONE_LOW_SURROGATE = String.fromCharCode(0xdc00);
const U_UMLAUT = String.fromCodePoint(0xfc);

/** Records every read and write of each named ambient global while installed. */
function trapGlobals(names: readonly string[]): string[] {
  const hits: string[] = [];
  for (const name of names) {
    const trap = new Proxy(
      {},
      {
        get: (_t, k) => {
          hits.push(`${name}.${String(k)}`);
          return () => null;
        },
        set: (_t, k) => {
          hits.push(`${name}.${String(k)}=`);
          return true;
        },
        has: (_t, k) => {
          hits.push(`${String(k)} in ${name}`);
          return false;
        },
      },
    );
    vi.stubGlobal(name, trap);
  }
  return hits;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// storageMethod
// ---------------------------------------------------------------------------

describe('storageMethod: the named method of the host storage area, bound to that area', () => {
  it('the returned method is bound: called bare it round-trips set / get / remove on the area', () => {
    const area = new MapStorage();
    const host = { sessionStorage: area };
    const setItem = storageMethod(host, 'sessionStorage', 'setItem');
    const getItem = storageMethod(host, 'sessionStorage', 'getItem');
    const removeItem = storageMethod(host, 'sessionStorage', 'removeItem');
    if (setItem === undefined || getItem === undefined || removeItem === undefined) {
      throw new Error('a well-formed area must yield all three methods');
    }
    setItem('k', 'v');
    expect(getItem('k')).toBe('v');
    expect(area.getItem('k')).toBe('v');
    removeItem('k');
    expect(getItem('k')).toBeNull();
  });

  it('passes the arguments and the return value straight through, unchanged', () => {
    const sentinel = { returned: true };
    const seen: unknown[][] = [];
    const host = {
      localStorage: {
        getItem: (...args: unknown[]) => {
          seen.push(args);
          return sentinel;
        },
      },
    };
    const getItem = storageMethod(host, 'localStorage', 'getItem');
    expect(getItem?.('a', 'b')).toBe(sentinel);
    expect(seen).toEqual([['a', 'b']]);
  });

  it('a throw from the storage method propagates out of the returned method', () => {
    const failure = new Error('quota');
    const host = {
      sessionStorage: {
        setItem: () => {
          throw failure;
        },
      },
    };
    const setItem = storageMethod(host, 'sessionStorage', 'setItem');
    expect(setItem).toBeTypeOf('function');
    expect(thrownBy(() => setItem?.('k', 'v'))).toBe(failure);
  });

  for (const asked of AREAS) {
    const other = asked === 'sessionStorage' ? 'localStorage' : 'sessionStorage';
    it(`asking for ${asked} reads ${asked} exactly once and never reads ${other}`, () => {
      const reads = { sessionStorage: 0, localStorage: 0 };
      const host = {
        get sessionStorage(): unknown {
          reads.sessionStorage += 1;
          return taggedArea('session');
        },
        get localStorage(): unknown {
          reads.localStorage += 1;
          return taggedArea('local');
        },
      };
      const getItem = storageMethod(host, asked, 'getItem');
      expect(reads[asked]).toBe(1);
      expect(reads[other]).toBe(0);
      const tag = asked === 'sessionStorage' ? 'session' : 'local';
      expect(getItem?.()).toBe(`${tag}.getItem`);
    });
  }

  for (const name of METHOD_NAMES) {
    it(`asking for ${name} yields that method`, () => {
      const host = { sessionStorage: taggedArea('session') };
      expect(storageMethod(host, 'sessionStorage', name)?.()).toBe(`session.${name}`);
    });
  }

  it('reads the method name on the area exactly once', () => {
    let nameReads = 0;
    const area = {
      get getItem(): unknown {
        nameReads += 1;
        return () => 'value';
      },
    };
    const getItem = storageMethod({ sessionStorage: area }, 'sessionStorage', 'getItem');
    expect(nameReads).toBe(1);
    expect(getItem?.('k')).toBe('value');
  });
});

describe('storageMethod: a missing or wrong-shaped host, area or method answers undefined', () => {
  it('positive control: a plain object area carrying the method answers a function', () => {
    const host = { sessionStorage: { getItem: () => 'x' } };
    expect(storageMethod(host, 'sessionStorage', 'getItem')).toBeTypeOf('function');
  });

  const shapeCases: ReadonlyArray<{ readonly what: string; readonly host: object | undefined }> = [
    { what: 'an undefined host', host: undefined },
    { what: 'an empty host', host: {} },
    { what: 'a null area', host: { sessionStorage: null } },
    { what: 'an undefined area', host: { sessionStorage: undefined } },
    { what: 'a number area', host: { sessionStorage: 7 } },
    { what: 'a string area', host: { sessionStorage: 'storage' } },
    { what: 'a boolean area', host: { sessionStorage: true } },
    {
      what: 'a function area carrying getItem',
      host: { sessionStorage: Object.assign(() => 'fn', { getItem: () => 'x' }) },
    },
    { what: 'an area missing the method', host: { sessionStorage: { setItem: () => 'x' } } },
    { what: 'a string method', host: { sessionStorage: { getItem: 'getItem' } } },
    { what: 'a number method', host: { sessionStorage: { getItem: 1 } } },
    { what: 'a null method', host: { sessionStorage: { getItem: null } } },
    { what: 'an object method', host: { sessionStorage: { getItem: {} } } },
    {
      what: 'an object method carrying its own bind',
      host: { sessionStorage: { getItem: { bind: () => () => 'bound' } } },
    },
  ];
  for (const { what, host } of shapeCases) {
    it(`${what} answers undefined without throwing`, () => {
      expect(storageMethod(host, 'sessionStorage', 'getItem')).toBeUndefined();
    });
  }

  const throwingCases: ReadonlyArray<{ readonly what: string; readonly host: object }> = [
    {
      what: 'a host whose area getter throws',
      host: {
        get sessionStorage(): unknown {
          return blocked();
        },
      },
    },
    {
      what: 'an area whose method-name getter throws',
      host: {
        sessionStorage: {
          get getItem(): unknown {
            return blocked();
          },
        },
      },
    },
    { what: 'a Proxy host whose get trap throws', host: throwingProxy() },
    { what: 'a Proxy area whose get trap throws', host: { sessionStorage: throwingProxy() } },
  ];
  for (const { what, host } of throwingCases) {
    it(`${what} answers undefined without throwing`, () => {
      expect(storageMethod(host, 'sessionStorage', 'getItem')).toBeUndefined();
    });
  }

  it('an absent or empty host reaches no ambient sessionStorage or localStorage', () => {
    const hits = trapGlobals(['sessionStorage', 'localStorage']);
    const answers: unknown[] = [];
    for (const host of [undefined, {}]) {
      for (const area of AREAS) {
        for (const name of METHOD_NAMES) answers.push(storageMethod(host, area, name));
      }
    }
    expect(hits).toEqual([]);
    expect(answers.every((a) => a === undefined)).toBe(true);
  });

  it('calibration: the trap records a bare ambient reach, so the zero-hit tests are not vacuous', () => {
    const hits = trapGlobals(['sessionStorage', 'localStorage', 'crypto']);
    const ambient = globalThis as unknown as {
      sessionStorage: { getItem(key: string): unknown };
      localStorage: { setItem(key: string, value: string): unknown };
      crypto: { getRandomValues(bytes: Uint8Array): unknown };
    };
    ambient.sessionStorage.getItem('k');
    ambient.localStorage.setItem('k', 'v');
    ambient.crypto.getRandomValues(new Uint8Array(1));
    expect(hits).toEqual([
      'sessionStorage.getItem',
      'localStorage.setItem',
      'crypto.getRandomValues',
    ]);
  });
});

// ---------------------------------------------------------------------------
// storageKeys
// ---------------------------------------------------------------------------

/** A storage listing its keys through `length` and `key(i)`; every member depends on `this`
 *  being the instance and records its use, so an unbound `key` call throws. */
class KeyedStorage {
  readonly #keys: readonly unknown[];
  readonly #calls: string[] = [];

  constructor(keys: readonly unknown[]) {
    this.#keys = keys;
  }

  get calls(): readonly string[] {
    return this.#calls;
  }

  get length(): number {
    return this.#keys.length;
  }

  key(i: number): unknown {
    this.#calls.push(`key(${i})`);
    return this.#keys[i] ?? null;
  }

  getItem(key: string): string | null {
    this.#calls.push(`getItem(${key})`);
    return 'value';
  }

  setItem(key: string): void {
    this.#calls.push(`setItem(${key})`);
  }

  removeItem(key: string): void {
    this.#calls.push(`removeItem(${key})`);
  }
}

const LISTED_KEYS = ['mr.authToken.v1|a|b', 'mr.authKind.v1|a|b', 'unrelated'] as const;

function sorted(keys: readonly string[] | undefined): string[] | undefined {
  return keys === undefined ? undefined : [...keys].sort();
}

describe('storageKeys: every key of the host storage area, listed through length and key(i)', () => {
  for (const asked of AREAS) {
    const other = asked === 'sessionStorage' ? 'localStorage' : 'sessionStorage';
    it(`lists every key of a well-formed ${asked}, reading ${asked} once and never ${other} [rb-169 C2.1]`, () => {
      const reads = { sessionStorage: 0, localStorage: 0 };
      const areas = {
        sessionStorage: new KeyedStorage(['session-only']),
        localStorage: new KeyedStorage(['local-only']),
      };
      areas[asked] = new KeyedStorage(LISTED_KEYS);
      const host = {
        get sessionStorage(): unknown {
          reads.sessionStorage += 1;
          return areas.sessionStorage;
        },
        get localStorage(): unknown {
          reads.localStorage += 1;
          return areas.localStorage;
        },
      };
      expect(sorted(storageKeys(host, asked))).toEqual([...LISTED_KEYS].sort());
      expect(reads[asked]).toBe(1);
      expect(reads[other]).toBe(0);
    });
  }

  it('never calls getItem, setItem or removeItem on the area [rb-169 C2.1]', () => {
    const area = new KeyedStorage(LISTED_KEYS);
    expect(sorted(storageKeys({ localStorage: area }, 'localStorage'))).toEqual(
      [...LISTED_KEYS].sort(),
    );
    expect(area.calls.filter((c) => !c.startsWith('key('))).toEqual([]);
    expect(area.calls.length, 'calibration: key(i) was called once per key').toBe(
      LISTED_KEYS.length,
    );
  });

  it('an empty area lists no keys, not undefined [rb-169 C2.1]', () => {
    expect(storageKeys({ localStorage: new KeyedStorage([]) }, 'localStorage')).toEqual([]);
  });

  it('skips a key(i) answer that is not a string [rb-169 C2.1]', () => {
    const area = new KeyedStorage(['first', null, 7, undefined, { k: 1 }, 'last']);
    expect(sorted(storageKeys({ localStorage: area }, 'localStorage'))).toEqual(['first', 'last']);
  });

  it('answers a fresh array each call: changing one answer leaves the next unchanged [rb-169 C2.1]', () => {
    const host = { localStorage: new KeyedStorage(LISTED_KEYS) };
    const first = storageKeys(host, 'localStorage');
    first?.splice(0);
    expect(sorted(storageKeys(host, 'localStorage'))).toEqual([...LISTED_KEYS].sort());
  });
});

describe('storageKeys: a missing, wrong-shaped or throwing host or area answers undefined', () => {
  it('positive control: a plain object area with length and key lists its keys [rb-169 C2.1]', () => {
    const keys = ['a', 'b'];
    const area = { length: 2, key: (i: number) => keys[i] ?? null };
    expect(sorted(storageKeys({ localStorage: area }, 'localStorage'))).toEqual(['a', 'b']);
  });

  const undefinedCases: ReadonlyArray<{
    readonly what: string;
    readonly host: object | undefined;
  }> = [
    { what: 'an undefined host', host: undefined },
    { what: 'an empty host', host: {} },
    { what: 'a null area', host: { localStorage: null } },
    { what: 'a string area', host: { localStorage: 'storage' } },
    {
      what: 'an area getter that throws',
      host: {
        get localStorage(): unknown {
          return blocked();
        },
      },
    },
    { what: 'an area without key', host: { localStorage: { length: 1 } } },
    { what: 'a key that is not a function', host: { localStorage: { length: 1, key: 'k' } } },
    {
      what: 'a length getter that throws',
      host: {
        localStorage: {
          get length(): number {
            return blocked();
          },
          key: () => 'k',
        },
      },
    },
    {
      what: 'a length that is not a number',
      host: { localStorage: { length: '1', key: () => 'k' } },
    },
    { what: 'a negative length', host: { localStorage: { length: -1, key: () => 'k' } } },
    { what: 'a fractional length', host: { localStorage: { length: 1.5, key: () => 'k' } } },
    { what: 'a NaN length', host: { localStorage: { length: Number.NaN, key: () => 'k' } } },
    { what: 'a key(i) that throws', host: { localStorage: { length: 2, key: () => blocked() } } },
    { what: 'a Proxy area whose get trap throws', host: { localStorage: throwingProxy() } },
  ];
  for (const { what, host } of undefinedCases) {
    it(`${what} answers undefined without throwing [rb-169 C2.1]`, () => {
      let answer: unknown = 'unset';
      expect(() => {
        answer = storageKeys(host, 'localStorage');
      }).not.toThrow();
      expect(answer).toBeUndefined();
    });
  }

  it('a key(i) that throws only on the last index still answers undefined, not a partial list [rb-169 C2.1]', () => {
    const area = { length: 3, key: (i: number) => (i === 2 ? blocked() : `k${i}`) };
    expect(storageKeys({ localStorage: area }, 'localStorage')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// drawRandomBytes
// ---------------------------------------------------------------------------

describe('drawRandomBytes: n bytes from the host crypto.getRandomValues', () => {
  it('calls getRandomValues once, with this = crypto and a Uint8Array of length n, and returns its fill', () => {
    const crypto = new PatternCrypto();
    const bytes = drawRandomBytes({ crypto }, 32);
    expect(crypto.received).toHaveLength(1);
    const passed = crypto.received[0];
    expect(passed).toBeInstanceOf(Uint8Array);
    expect(passed.length).toBe(32);
    expect(bytes).toBe(passed);
    expect(bytes).toEqual(pattern(32));
  });

  it('ignores the callee return value: the array passed in comes back, length n', () => {
    const received: Uint8Array[] = [];
    const crypto = {
      getRandomValues: (bytes: Uint8Array) => {
        received.push(bytes);
        bytes.fill(7);
        return new Uint8Array(bytes.length + 1).fill(9);
      },
    };
    const bytes = drawRandomBytes({ crypto }, 16);
    expect(bytes).toBe(received[0]);
    expect(bytes).toEqual(new Uint8Array(16).fill(7));
  });

  it('hands back the allocated array untouched, without judging its contents', () => {
    // A callee that writes nothing leaves the fresh allocation as it is; the helper returns it.
    const crypto = { getRandomValues: () => undefined };
    expect(drawRandomBytes({ crypto }, 8)).toEqual(new Uint8Array(8));
  });

  it('n = 0 yields an empty Uint8Array, not undefined', () => {
    const bytes = drawRandomBytes({ crypto: new PatternCrypto() }, 0);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes?.length).toBe(0);
  });

  it('n = -1 (refused by the Uint8Array constructor) yields undefined', () => {
    const crypto = new PatternCrypto();
    expect(drawRandomBytes({ crypto }, -1)).toBeUndefined();
    expect(crypto.received).toHaveLength(0);
  });
});

describe('drawRandomBytes: no usable crypto yields undefined and no other source', () => {
  it('positive control: a well-formed crypto yields n bytes', () => {
    expect(drawRandomBytes({ crypto: { getRandomValues: fillOnes } }, 4)).toEqual(
      new Uint8Array(4).fill(1),
    );
  });

  const noBytesCases: ReadonlyArray<{ readonly what: string; readonly host: object | undefined }> =
    [
      { what: 'an undefined host', host: undefined },
      { what: 'an empty host', host: {} },
      { what: 'an undefined crypto', host: { crypto: undefined } },
      { what: 'a null crypto', host: { crypto: null } },
      { what: 'a number crypto', host: { crypto: 7 } },
      { what: 'a string crypto', host: { crypto: 'crypto' } },
      {
        what: 'a function crypto carrying getRandomValues',
        host: { crypto: Object.assign(() => 'fn', { getRandomValues: fillOnes }) },
      },
      { what: 'a crypto without getRandomValues', host: { crypto: {} } },
      { what: 'a string getRandomValues', host: { crypto: { getRandomValues: 'fill' } } },
      { what: 'a number getRandomValues', host: { crypto: { getRandomValues: 1 } } },
      { what: 'an object getRandomValues', host: { crypto: { getRandomValues: {} } } },
      {
        what: 'an object getRandomValues carrying its own call',
        host: { crypto: { getRandomValues: { call: () => 1 } } },
      },
      {
        what: 'a throwing getRandomValues',
        host: { crypto: { getRandomValues: () => blocked() } },
      },
      {
        what: 'a throwing crypto getter',
        host: {
          get crypto(): unknown {
            return blocked();
          },
        },
      },
      {
        what: 'a throwing getRandomValues getter',
        host: {
          crypto: {
            get getRandomValues(): unknown {
              return blocked();
            },
          },
        },
      },
      { what: 'a Proxy host whose get trap throws', host: throwingProxy() },
    ];
  for (const { what, host } of noBytesCases) {
    it(`${what} yields undefined without throwing`, () => {
      expect(drawRandomBytes(host, 32)).toBeUndefined();
    });
  }

  it('no no-bytes path calls Math.random or reaches the ambient crypto', () => {
    const random = vi.spyOn(Math, 'random');
    const hits = trapGlobals(['crypto']);
    const answers = noBytesCases.map(({ host }) => drawRandomBytes(host, 32));
    const randomCalls = random.mock.calls.length;
    expect(hits).toEqual([]);
    expect(randomCalls).toBe(0);
    expect(answers.every((a) => a === undefined)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// toLowerHex
// ---------------------------------------------------------------------------

describe('toLowerHex: lowercase base16, two characters per byte', () => {
  it('no bytes encode to the empty string', () => {
    expect(toLowerHex(new Uint8Array([]))).toBe('');
  });

  it('a low byte is zero-padded to two characters', () => {
    expect(toLowerHex(new Uint8Array([0x05]))).toBe('05');
  });

  it('zero, a low byte and 0xff encode in order', () => {
    expect(toLowerHex(new Uint8Array([0x00, 0x05, 0xff]))).toBe('0005ff');
  });

  it('bytes at or above 0x0a use lowercase letters', () => {
    expect(toLowerHex(new Uint8Array([0xab, 0xcd, 0xef]))).toBe('abcdef');
  });

  it('property: matches Node hex encoding, two characters per byte', () => {
    fc.assert(
      fc.property(fc.uint8Array(), (bytes) => {
        const hex = toLowerHex(bytes);
        expect(hex.length).toBe(2 * bytes.length);
        expect(hex).toBe(Buffer.from(bytes).toString('hex'));
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// targetKey
// ---------------------------------------------------------------------------

describe('targetKey: <prefix>|<encoded uri>|<encoded db>', () => {
  it('encodes the separator inside both segments', () => {
    expect(targetKey('p', 'a|b', 'c|d')).toBe('p|a%7Cb|c%7Cd');
  });

  it('encodes each segment on its own: % in the uri, a space in the db', () => {
    expect(targetKey('p', 'a%b', 'x y')).toBe('p|a%25b|x%20y');
  });

  it('encodes a non-ASCII character as its UTF-8 percent form in either segment', () => {
    expect(targetKey('p', U_UMLAUT, 'z')).toBe('p|%C3%BC|z');
    expect(targetKey('p', 'z', U_UMLAUT)).toBe('p|z|%C3%BC');
  });

  it('encodes : / ? # & = as a URI component, preserving case', () => {
    expect(targetKey('P', 'Host:3000/Path?q=A&r#F', 'Monster-Realm-Playtest')).toBe(
      'P|Host%3A3000%2FPath%3Fq%3DA%26r%23F|Monster-Realm-Playtest',
    );
  });

  it('empty uri and db give two empty segments', () => {
    expect(targetKey('p', '', '')).toBe('p||');
  });

  it('the prefix is used verbatim, even when it carries | and %', () => {
    expect(targetKey('p|x%', 'u', 'd')).toBe('p|x%|u|d');
  });

  it('a lone surrogate in the uri throws URIError', () => {
    expect(thrownBy(() => targetKey('p', LONE_HIGH_SURROGATE, 'd'))).toBeInstanceOf(URIError);
  });

  it('a lone surrogate in the db throws URIError', () => {
    expect(thrownBy(() => targetKey('p', 'u', LONE_LOW_SURROGATE))).toBeInstanceOf(URIError);
  });

  it('property: the key after the prefix splits into two segments that decode to uri and db', () => {
    fc.assert(
      fc.property(fc.string(), wellFormedString, wellFormedString, (prefix, uri, db) => {
        const key = targetKey(prefix, uri, db);
        expect(key.startsWith(`${prefix}|`)).toBe(true);
        const segments = key.slice(prefix.length + 1).split('|');
        expect(segments).toHaveLength(2);
        expect(decodeURIComponent(segments[0])).toBe(uri);
        expect(decodeURIComponent(segments[1])).toBe(db);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// The callers' storage keys, byte for byte
// ---------------------------------------------------------------------------

const URI = 'Host.Example:3000/Realm|Mixed';
const DB = 'Monster/Realm|Playtest:A';
const ENC_URI = 'Host.Example%3A3000%2FRealm%7CMixed';
const ENC_DB = 'Monster%2FRealm%7CPlaytest%3AA';

describe('the callers derive byte-identical storage keys through the shared helpers', () => {
  it('the three exported prefixes are the literal namespaces', () => {
    expect(AUTH_KIND_KEY_PREFIX).toBe('mr.authKind.v1');
    expect(CLAIM_CODE_KEY_PREFIX).toBe('mr.claimCode.v1');
    expect(OIDC_FLOW_KEY_PREFIX).toBe('mr.oidcFlow.v1');
  });

  it('authKindStorageKey is the literal mr.authKind.v1 key', () => {
    expect(authKindStorageKey(URI, DB)).toBe(`mr.authKind.v1|${ENC_URI}|${ENC_DB}`);
    expect(authKindStorageKey(URI, DB)).toBe(
      'mr.authKind.v1|Host.Example%3A3000%2FRealm%7CMixed|Monster%2FRealm%7CPlaytest%3AA',
    );
  });

  it('claimCodeStorageKey is the literal mr.claimCode.v1 key', () => {
    expect(claimCodeStorageKey(URI, DB)).toBe(
      'mr.claimCode.v1|Host.Example%3A3000%2FRealm%7CMixed|Monster%2FRealm%7CPlaytest%3AA',
    );
  });

  it('oidcFlowStorageKey is the literal mr.oidcFlow.v1 key', () => {
    expect(oidcFlowStorageKey(URI, DB)).toBe(
      'mr.oidcFlow.v1|Host.Example%3A3000%2FRealm%7CMixed|Monster%2FRealm%7CPlaytest%3AA',
    );
  });

  it('a tab-kept reconnect token is written once, under the literal key, into sessionStorage', () => {
    const session = new MapStorage();
    const local = new MapStorage();
    const host = { sessionStorage: session, localStorage: local };
    createAuthTokenGate(URI, DB, host, 'tab').onConnected('tok');
    expect(session.calls).toEqual([
      {
        method: 'setItem',
        args: [
          'mr.authToken.v1|Host.Example%3A3000%2FRealm%7CMixed|Monster%2FRealm%7CPlaytest%3AA',
          'tok',
        ],
      },
    ]);
    expect(local.calls).toEqual([]);
  });

  it('a device-kept reconnect token is written once, under the literal key, into localStorage', () => {
    const session = new MapStorage();
    const local = new MapStorage();
    const host = { sessionStorage: session, localStorage: local };
    createAuthTokenGate(URI, DB, host, 'device').onConnected('tok');
    expect(local.calls).toEqual([
      {
        method: 'setItem',
        args: [
          'mr.authToken.v1|Host.Example%3A3000%2FRealm%7CMixed|Monster%2FRealm%7CPlaytest%3AA',
          'tok',
        ],
      },
    ]);
    expect(session.calls).toEqual([]);
  });

  it('the first-run nudge is written once, value 1, under the literal nudge key', () => {
    const session = new MapStorage();
    claimCode.markFirstRunNudgeSeen({ sessionStorage: session }, URI, DB);
    expect(session.calls).toEqual([
      {
        method: 'setItem',
        args: [
          'mr.claimCode.v1|nudge|Host.Example%3A3000%2FRealm%7CMixed|Monster%2FRealm%7CPlaytest%3AA',
          '1',
        ],
      },
    ]);
  });

  it('property: each exported key function equals targetKey over its literal prefix', () => {
    fc.assert(
      fc.property(wellFormedString, wellFormedString, (uri, db) => {
        expect(authKindStorageKey(uri, db)).toBe(targetKey('mr.authKind.v1', uri, db));
        expect(claimCodeStorageKey(uri, db)).toBe(targetKey('mr.claimCode.v1', uri, db));
        expect(oidcFlowStorageKey(uri, db)).toBe(targetKey('mr.oidcFlow.v1', uri, db));
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Each caller's own `try` around the bound storage method
// ---------------------------------------------------------------------------

type MethodName = (typeof METHOD_NAMES)[number];

/** A storage over a seeded Map whose one named method always throws, counting the throws. */
class FailingStorage {
  readonly #map: Map<string, string>;
  readonly #failing: MethodName;
  throws = 0;

  constructor(seed: Readonly<Record<string, string>>, failing: MethodName) {
    this.#map = new Map(Object.entries(seed));
    this.#failing = failing;
  }

  getItem(key: string): string | null {
    this.#failIf('getItem');
    return this.#map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#failIf('setItem');
    this.#map.set(key, value);
  }

  removeItem(key: string): void {
    this.#failIf('removeItem');
    this.#map.delete(key);
  }

  #failIf(name: MethodName): void {
    if (name !== this.#failing) return;
    this.throws += 1;
    throw new Error('storage blocked');
  }
}

const OIDC_CONFIG = {
  issuer: 'https://issuer.invalid',
  clientId: 'client',
  redirectUri: 'https://app.invalid/',
  uri: 'u',
  db: 'd',
} as const;
const OIDC_DISCOVERY_URL = 'https://issuer.invalid/.well-known/openid-configuration';
const OIDC_TOKEN_URL = 'https://issuer.invalid/token';
const OIDC_REFRESH_KEY = 'mr.oidcFlow.v1|u|d|refresh';
const OIDC_CODE_KEY = 'mr.oidcFlow.v1|u|d|code';
const OIDC_VERIFIER_KEY = 'mr.oidcFlow.v1|u|d|verifier';

interface FakeResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** An issuer serving the discovery document and one fixed token-endpoint body; records URLs. */
function fakeIssuer(tokenBody: unknown): {
  readonly urls: string[];
  readonly fetch: (url: string) => Promise<FakeResponse>;
} {
  const urls: string[] = [];
  const respond = (ok: boolean, body: unknown): FakeResponse => ({
    ok,
    status: ok ? 200 : 404,
    json: async () => body,
  });
  const fetch = async (url: string): Promise<FakeResponse> => {
    urls.push(url);
    if (url === OIDC_DISCOVERY_URL) {
      return respond(true, {
        authorization_endpoint: 'https://issuer.invalid/authorize',
        token_endpoint: OIDC_TOKEN_URL,
      });
    }
    if (url === OIDC_TOKEN_URL) return respond(true, tokenBody);
    return respond(false, {});
  };
  return { urls, fetch };
}

describe('each caller answers quietly when the bound storage method throws', () => {
  it('oidc: a refresh whose rotated-token write throws still resolves ok with the id token', async () => {
    const storage = new FailingStorage({ [OIDC_REFRESH_KEY]: 'r1' }, 'setItem');
    const issuer = fakeIssuer({ id_token: 'idt', refresh_token: 'r2' });
    const host = { sessionStorage: storage, fetch: issuer.fetch };
    const outcome = await createOidcClient(host, OIDC_CONFIG).renewOrExchange();
    expect(outcome).toEqual({ kind: 'ok', token: 'idt' });
    expect(storage.throws).toBe(1);
    expect(issuer.urls).toEqual([OIDC_DISCOVERY_URL, OIDC_TOKEN_URL]);
  });

  it('oidc: a throwing read answers no return leg and no session, with no network', async () => {
    const storage = new FailingStorage({ [OIDC_REFRESH_KEY]: 'r1' }, 'getItem');
    const issuer = fakeIssuer({ id_token: 'idt' });
    const host = {
      sessionStorage: storage,
      fetch: issuer.fetch,
      location: { search: '?code=c&state=s', pathname: '/' },
    };
    const client = createOidcClient(host, OIDC_CONFIG);
    expect(client.consumeReturnLeg()).toBe(false);
    expect(await client.renewOrExchange()).toEqual({ kind: 'no-session' });
    expect(storage.throws).toBeGreaterThan(0);
    expect(issuer.urls).toEqual([]);
  });

  it('oidc: an exchange whose single-use deletes throw still resolves ok with the id token', async () => {
    const seed = { [OIDC_CODE_KEY]: 'c', [OIDC_VERIFIER_KEY]: 'v' };
    const storage = new FailingStorage(seed, 'removeItem');
    const issuer = fakeIssuer({ id_token: 'idt' });
    const host = { sessionStorage: storage, fetch: issuer.fetch };
    const outcome = await createOidcClient(host, OIDC_CONFIG).renewOrExchange();
    expect(outcome).toEqual({ kind: 'ok', token: 'idt' });
    expect(storage.throws).toBe(2);
    expect(issuer.urls).toEqual([OIDC_DISCOVERY_URL, OIDC_TOKEN_URL]);
  });

  it('authToken: a throwing read gives no token for the next attempt', () => {
    const storage = new FailingStorage({}, 'getItem');
    const gate = createAuthTokenGate('u', 'd', { sessionStorage: storage }, 'tab');
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(storage.throws).toBe(1);
  });

  it('claimCode: a throwing write mints no code', () => {
    const storage = new FailingStorage({}, 'setItem');
    const host = { sessionStorage: storage, crypto: { getRandomValues: fillOnes } };
    expect(claimCode.mint(host, 'u', 'd')).toBeUndefined();
    expect(storage.throws).toBe(1);
  });

  it('claimCode: a throwing read reads no code', () => {
    const storage = new FailingStorage({}, 'getItem');
    expect(claimCode.read({ sessionStorage: storage }, 'u', 'd')).toBeUndefined();
    expect(storage.throws).toBe(1);
  });
});
