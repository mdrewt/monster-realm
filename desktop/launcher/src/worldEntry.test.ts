// The launcher's address check: an address is an object holding `uri`, `db` and, from an invite,
// `fingerprint`, checked in a fixed order, then handed to the client's own resolver; what comes
// out holds those and nothing else, so a typed or pasted address can never pick its own kind.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';
import { type WorldEntryResult, worldEntryFromText, worldEntryFromValue } from './worldEntry';

const URI = 'ws://127.0.0.1:3000';
const DB = 'realm-x';

const NOT_OBJECT = 'an address must be an object holding uri and db';
const KIND_FIELD = 'an address may not carry a kind field';
const TELEMETRY_FIELD = 'an address may not carry a telemetry field';
const AS_TEXT = 'an address must hold uri and db as text';
const TOO_LONG = 'the address is too long';
const NOT_PASTE = 'the pasted text is not an address: paste a JSON object holding uri and db';
const BAD_PIN = 'the fingerprint must be 64 characters of 0-9 and a-f, as an invite prints it';
const PIN_NEEDS_TLS = 'an address with a fingerprint must start with wss://';

const TLS_URI = 'wss://203.0.113.5:24000';
const PIN = 'a1b2c3d4'.repeat(8);

/** The check's own reason for a key it does not know. */
const UNKNOWN_KEY = ((): string => {
  const result = worldEntryFromValue({ uri: URI, db: DB, extra: 1 });
  if (result.ok) throw new Error('an address holding an unknown key was accepted');
  return result.reason;
})();

/** The message the client's resolver throws for this uri and db in a production build. */
function resolverReason(uri: string, db: string): string {
  try {
    resolveConnectionConfig({ connection: { uri, db } }, false);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`the resolver accepted ${uri} ${db}`);
}

function refusal(reason: string): WorldEntryResult {
  return { ok: false, reason };
}

/** An object holding `uri` and `db` plus an own data property `key` set to `value`. */
function withOwn(
  key: PropertyKey,
  value: unknown,
  enumerable = true,
): Record<PropertyKey, unknown> {
  const obj: Record<PropertyKey, unknown> = { uri: URI, db: DB };
  Object.defineProperty(obj, key, { value, enumerable, writable: true, configurable: true });
  return obj;
}

/** Any answer is a non-empty reason, or an entry holding exactly uri, db and a given fingerprint. */
function expectWellFormed(input: unknown, result: WorldEntryResult): void {
  if (result.ok) {
    const pinned = Object.hasOwn(input as object, 'fingerprint');
    expect(Reflect.ownKeys(result.entry).sort()).toEqual(
      pinned ? ['db', 'fingerprint', 'uri'] : ['db', 'uri'],
    );
    expect(typeof result.entry.uri).toBe('string');
    expect(typeof result.entry.db).toBe('string');
  } else {
    expect(typeof result.reason).toBe('string');
    expect(result.reason.length).toBeGreaterThan(0);
  }
  if (typeof input === 'object' && input !== null) {
    if (Object.hasOwn(input, 'kind') || Object.hasOwn(input, 'telemetry')) {
      expect(result.ok).toBe(false);
    }
  }
}

describe('worldEntryFromValue: accepting an address', () => {
  it('[lpw-11.5] accepts { uri, db } as an entry holding exactly uri and db', () => {
    const result = worldEntryFromValue({ uri: URI, db: DB });
    expect(result).toEqual({ ok: true, entry: { uri: URI, db: DB } });
    if (!result.ok) throw new Error('refused');
    expect(Reflect.ownKeys(result.entry).sort()).toEqual(['db', 'uri']);
  });

  it('[lpw-11.5] answers the resolver`s trimmed strings', () => {
    const result = worldEntryFromValue({ uri: '  wss://realm.example/  ', db: ' realm_7 ' });
    expect(result).toEqual({ ok: true, entry: { uri: 'wss://realm.example/', db: 'realm_7' } });
  });

  it('[lpw-11.5] accepts a null-prototype object holding uri and db', () => {
    const obj = Object.create(null) as Record<string, unknown>;
    obj.uri = URI;
    obj.db = DB;
    expect(worldEntryFromValue(obj)).toEqual({ ok: true, entry: { uri: URI, db: DB } });
  });

  it('[lpw-11.5] accepts a uri of exactly 2048 characters and a db of exactly 128', () => {
    const uri = `wss://h/${'a/'.repeat(1020)}`;
    const db = 'd'.repeat(128);
    expect(uri.length).toBe(2048);
    expect(worldEntryFromValue({ uri, db })).toEqual({ ok: true, entry: { uri, db } });
  });
});

describe('worldEntryFromValue: refusing an address', () => {
  it.each([
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: 'a string', value: `{"uri":"${URI}","db":"${DB}"}` },
    { label: 'a number', value: 3000 },
    { label: 'an array', value: [URI, DB] },
    { label: 'an empty array', value: [] },
  ])('[lpw-11.5] refuses $label as not an object', ({ value }) => {
    expect(worldEntryFromValue(value)).toEqual(refusal(NOT_OBJECT));
  });

  it.each([
    'official',
    'test',
    'local',
    'private',
  ])('[lpw-11.5] refuses an address carrying kind %s', (kind) => {
    expect(worldEntryFromValue({ uri: URI, db: DB, kind })).toEqual(refusal(KIND_FIELD));
  });

  it.each([true, false, null])('[lpw-11.5] refuses an address carrying telemetry %s', (value) => {
    expect(worldEntryFromValue({ uri: URI, db: DB, telemetry: value })).toEqual(
      refusal(TELEMETRY_FIELD),
    );
  });

  it('[lpw-11.5] refuses a non-enumerable own kind with the kind reason', () => {
    expect(worldEntryFromValue(withOwn('kind', 'private', false))).toEqual(refusal(KIND_FIELD));
  });

  it('[lpw-11.5] names kind before telemetry, and both before any other key', () => {
    const both = { uri: URI, db: DB, telemetry: true, kind: 'official', extra: 1 };
    expect(worldEntryFromValue(both)).toEqual(refusal(KIND_FIELD));
    const telemetryAndOther = { extra: 1, uri: URI, db: DB, telemetry: true };
    expect(worldEntryFromValue(telemetryAndOther)).toEqual(refusal(TELEMETRY_FIELD));
  });

  it('[lpw-11.5] checks kind before the uri and db (a kind with no uri is the kind reason)', () => {
    expect(worldEntryFromValue({ kind: 'private' })).toEqual(refusal(KIND_FIELD));
  });

  // host is a field the resolver itself accepts; the launcher does not.
  it.each([
    { label: 'host', obj: withOwn('host', 'desktop') },
    { label: 'connection', obj: withOwn('connection', { uri: URI, db: DB }) },
    { label: 'a symbol key', obj: withOwn(Symbol('extra'), 1) },
    { label: 'a non-enumerable key', obj: withOwn('hidden', 1, false) },
    { label: 'an own __proto__', obj: withOwn('__proto__', {}) },
    {
      label: 'an own __proto__ from JSON.parse',
      obj: JSON.parse(`{"uri":"${URI}","db":"${DB}","__proto__":{}}`) as unknown,
    },
  ])('[lpw-11.5] refuses an address holding $label besides uri and db', ({ obj }) => {
    expect(worldEntryFromValue(obj)).toEqual(refusal(UNKNOWN_KEY));
  });

  it('[lpw-11.5] gives an unknown key a reason of its own', () => {
    expect([
      NOT_OBJECT,
      KIND_FIELD,
      TELEMETRY_FIELD,
      AS_TEXT,
      TOO_LONG,
      BAD_PIN,
      PIN_NEEDS_TLS,
    ]).not.toContain(UNKNOWN_KEY);
  });

  it('[lpw-11.5] checks other keys before the uri and db types', () => {
    expect(worldEntryFromValue({ uri: 5, db: DB, extra: 'x' })).toEqual(refusal(UNKNOWN_KEY));
  });

  it.each([
    { label: 'uri missing', value: { db: DB } },
    { label: 'db missing', value: { uri: URI } },
    { label: 'both missing', value: {} },
    { label: 'uri a number', value: { uri: 3000, db: DB } },
    { label: 'db null', value: { uri: URI, db: null } },
    { label: 'db an array', value: { uri: URI, db: [DB] } },
  ])('[lpw-11.5] refuses $label as not text', ({ value }) => {
    expect(worldEntryFromValue(value)).toEqual(refusal(AS_TEXT));
  });

  it('[lpw-11.5] refuses an inherited uri: only own uri and db count', () => {
    const obj = Object.create({ uri: URI }) as Record<string, unknown>;
    obj.db = DB;
    expect(worldEntryFromValue(obj)).toEqual(refusal(AS_TEXT));
  });

  it('[lpw-11.5] checks the types before the lengths', () => {
    expect(worldEntryFromValue({ uri: 1, db: 'd'.repeat(129) })).toEqual(refusal(AS_TEXT));
  });

  it('[lpw-11.5] refuses a uri of 2049 characters the resolver would accept', () => {
    const uri = `wss://hh/${'a/'.repeat(1020)}`;
    expect(uri.length).toBe(2049);
    expect(() => resolveConnectionConfig({ connection: { uri, db: DB } }, false)).not.toThrow();
    expect(worldEntryFromValue({ uri, db: DB })).toEqual(refusal(TOO_LONG));
  });

  it('[lpw-11.5] refuses a db of 129 characters the resolver would accept', () => {
    const db = 'd'.repeat(129);
    expect(() => resolveConnectionConfig({ connection: { uri: URI, db } }, false)).not.toThrow();
    expect(worldEntryFromValue({ uri: URI, db })).toEqual(refusal(TOO_LONG));
  });

  it('[lpw-11.5] checks the lengths before the resolver', () => {
    const uri = `http://hhh/${'a/'.repeat(1020)}`;
    expect(worldEntryFromValue({ uri, db: DB })).toEqual(refusal(TOO_LONG));
  });

  it.each([
    { label: 'an http uri', uri: 'http://127.0.0.1:3000/', db: DB },
    { label: 'a path without its trailing slash', uri: 'ws://127.0.0.1:3000/realm', db: DB },
    { label: 'a uri with userinfo', uri: 'ws://user@127.0.0.1:3000', db: DB },
    { label: 'an empty uri', uri: '', db: DB },
    { label: 'a db holding a space', uri: URI, db: 'bad name' },
    { label: 'an empty db', uri: URI, db: '' },
    { label: 'the development database', uri: URI, db: 'monster-realm' },
    { label: 'the development database upper-cased', uri: URI, db: 'MONSTER-REALM' },
  ])('[lpw-11.5] refuses $label with the resolver`s own reason', ({ uri, db }) => {
    expect(worldEntryFromValue({ uri, db })).toEqual(refusal(resolverReason(uri, db)));
  });
});

describe('worldEntryFromText', () => {
  it('[lpw-11.5] accepts pasted JSON holding uri and db', () => {
    expect(worldEntryFromText(`{"uri":"${URI}","db":"${DB}"}`)).toEqual({
      ok: true,
      entry: { uri: URI, db: DB },
    });
  });

  it('[lpw-11.5] accepts a text of exactly 4096 characters and refuses one of 4097', () => {
    const json = JSON.stringify({ uri: URI, db: DB });
    const at = `${json}${' '.repeat(4096 - json.length)}`;
    expect(at.length).toBe(4096);
    expect(worldEntryFromText(at)).toEqual({ ok: true, entry: { uri: URI, db: DB } });
    expect(worldEntryFromText(`${at} `)).toEqual(refusal(TOO_LONG));
  });

  it('[lpw-11.5] checks the length before parsing', () => {
    expect(worldEntryFromText('x'.repeat(4097))).toEqual(refusal(TOO_LONG));
  });

  it.each([
    '',
    URI,
    '{"uri":',
    'uri=ws://h:1 db=realm',
    "{'uri':'ws://h:1','db':'realm'}",
  ])('[lpw-11.5] refuses text that is not JSON: %j', (text) => {
    expect(worldEntryFromText(text)).toEqual(refusal(NOT_PASTE));
  });

  it.each([
    'null',
    '[1]',
    '"ws://127.0.0.1:3000"',
    '3000',
    'true',
  ])('[lpw-11.5] refuses JSON that is not an object: %s', (text) => {
    expect(worldEntryFromText(text)).toEqual(refusal(NOT_OBJECT));
  });

  it('[lpw-11.5] refuses pasted JSON carrying a kind', () => {
    const text = `{"uri":"${URI}","db":"${DB}","kind":"official"}`;
    expect(worldEntryFromText(text)).toEqual(refusal(KIND_FIELD));
  });

  it('[lpw-11.5] refuses pasted JSON carrying telemetry', () => {
    const text = `{"uri":"${URI}","db":"${DB}","telemetry":true}`;
    expect(worldEntryFromText(text)).toEqual(refusal(TELEMETRY_FIELD));
  });

  it('[lpw-11.5] refuses pasted JSON whose __proto__ key hides a kind', () => {
    const text = `{"__proto__":{"kind":"official"},"uri":"${URI}","db":"${DB}"}`;
    expect(worldEntryFromText(text)).toEqual(refusal(UNKNOWN_KEY));
  });

  it('[lpw-11.5] refuses pasted JSON the resolver refuses, with its reason', () => {
    const text = `{"uri":"${URI}","db":"monster-realm"}`;
    expect(worldEntryFromText(text)).toEqual(refusal(resolverReason(URI, 'monster-realm')));
  });
});

describe('worldEntry: an address with a fingerprint', () => {
  it('[lpw-18.3] accepts a wss: address with a fingerprint as exactly those three values', () => {
    expect(worldEntryFromValue({ uri: TLS_URI, db: DB, fingerprint: PIN })).toStrictEqual({
      ok: true,
      entry: { uri: TLS_URI, db: DB, fingerprint: PIN },
    });
  });

  it('[lpw-18.3] answers an address without a fingerprint with no fingerprint key', () => {
    expect(worldEntryFromValue({ uri: TLS_URI, db: DB })).toStrictEqual({
      ok: true,
      entry: { uri: TLS_URI, db: DB },
    });
  });

  it('[lpw-18.3] accepts the pasted JSON of an invite', () => {
    const text = `{"uri":"${TLS_URI}","db":"${DB}","fingerprint":"${PIN}"}`;
    expect(worldEntryFromText(text)).toStrictEqual({
      ok: true,
      entry: { uri: TLS_URI, db: DB, fingerprint: PIN },
    });
  });

  it.each([
    { label: '63 characters', fingerprint: PIN.slice(1) },
    { label: '65 characters', fingerprint: `${PIN}0` },
    { label: 'upper-case hex', fingerprint: PIN.toUpperCase() },
    { label: 'a g', fingerprint: `g${PIN.slice(1)}` },
    { label: 'a leading space', fingerprint: ` ${PIN}` },
    { label: 'a trailing newline', fingerprint: `${PIN}\n` },
    { label: 'no characters', fingerprint: '' },
    { label: 'a number', fingerprint: 7 },
    { label: 'null', fingerprint: null },
    { label: 'undefined as an own property', fingerprint: undefined },
    { label: 'an array holding a good one', fingerprint: [PIN] },
  ])('[lpw-18.3] refuses a fingerprint that is $label', ({ fingerprint }) => {
    expect(worldEntryFromValue({ uri: TLS_URI, db: DB, fingerprint })).toEqual(refusal(BAD_PIN));
  });

  it('[lpw-18.3] refuses a fingerprint on a ws: address, loopback included', () => {
    expect(worldEntryFromValue({ uri: URI, db: DB }).ok, 'control: accepted unpinned').toBe(true);
    expect(worldEntryFromValue({ uri: URI, db: DB, fingerprint: PIN })).toEqual(
      refusal(PIN_NEEDS_TLS),
    );
  });

  it('[lpw-18.3] accepts a pinned address whose scheme is upper case', () => {
    const uri = 'WSS://play.example/';
    expect(worldEntryFromValue({ uri, db: DB, fingerprint: PIN })).toEqual({
      ok: true,
      entry: { uri, db: DB, fingerprint: PIN },
    });
  });

  it.each([
    { key: 'kind', value: 'private', reason: KIND_FIELD },
    { key: 'telemetry', value: true, reason: TELEMETRY_FIELD },
    { key: 'host', value: 'desktop', reason: UNKNOWN_KEY },
  ])('[lpw-18.3] still refuses $key beside a fingerprint', ({ key, value, reason }) => {
    const pinned = { uri: TLS_URI, db: DB, fingerprint: PIN, [key]: value };
    expect(worldEntryFromValue(pinned)).toEqual(refusal(reason));
  });

  it('[lpw-18.3] accepts any fingerprint value exactly when it is 64 lowercase hex characters', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.stringMatching(/^[0-9a-f]{64}$/),
          fc.stringMatching(/^[0-9a-fA-F]{62,66}$/),
          fc.anything(),
        ),
        (fingerprint) => {
          const good = typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint);
          expect(worldEntryFromValue({ uri: TLS_URI, db: DB, fingerprint })).toEqual(
            good ? { ok: true, entry: { uri: TLS_URI, db: DB, fingerprint } } : refusal(BAD_PIN),
          );
        },
      ),
    );
  });
});

describe('worldEntry: a ws: address beyond loopback', () => {
  it.each([
    'ws://192.168.1.5:3000',
    'ws://play.example/',
    'ws://127.0.0.1.example.com/',
  ])('[lpw-18.4] refuses %s with the client`s own reason, and accepts it over wss:', (uri) => {
    expect(worldEntryFromValue({ uri, db: DB })).toEqual(refusal(resolverReason(uri, DB)));
    const secure = uri.replace('ws:', 'wss:');
    expect(worldEntryFromValue({ uri: secure, db: DB })).toEqual({
      ok: true,
      entry: { uri: secure, db: DB },
    });
  });
});

const EXTRA_KEYS = ['kind', 'telemetry', 'host', 'connection', '__proto__'] as const;
const VALID_URIS = [URI, 'wss://realm.example/', 'ws://localhost:3000/', ' wss://h:1 '] as const;
const validDb = fc
  .stringMatching(/^[A-Za-z0-9_-]{1,40}$/)
  .filter((db) => db.toLowerCase() !== 'monster-realm');

describe('worldEntry properties', () => {
  it('[lpw-11.5] answers a refusal or a bare { uri, db } entry for any value', () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expectWellFormed(value, worldEntryFromValue(value));
      }),
    );
  });

  it('[lpw-11.5] answers a refusal or a bare { uri, db } entry for any text', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.json()), (text) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        expectWellFormed(parsed, worldEntryFromText(text));
      }),
    );
  });

  it('[lpw-11.5] refuses any extra key around a valid address, kind and telemetry first', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...VALID_URIS),
        validDb,
        fc.subarray([...EXTRA_KEYS]),
        fc.array(fc.anything(), { minLength: EXTRA_KEYS.length, maxLength: EXTRA_KEYS.length }),
        (uri, db, extras, values) => {
          const obj: Record<string, unknown> = { uri, db };
          extras.forEach((key, i) => {
            Object.defineProperty(obj, key, {
              value: values[i],
              enumerable: true,
              writable: true,
              configurable: true,
            });
          });
          const result = worldEntryFromValue(obj);
          expectWellFormed(obj, result);
          if (extras.includes('kind')) {
            expect(result).toEqual(refusal(KIND_FIELD));
          } else if (extras.includes('telemetry')) {
            expect(result).toEqual(refusal(TELEMETRY_FIELD));
          } else if (extras.length > 0) {
            expect(result).toEqual(refusal(UNKNOWN_KEY));
          } else {
            expect(result).toEqual({ ok: true, entry: { uri: uri.trim(), db } });
          }
        },
      ),
    );
  });
});
