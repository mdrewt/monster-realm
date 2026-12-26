// net/connectionConfig.test.ts — the connection-target resolver over the page's shell document.
//
// `resolveConnectionConfig(doc, isDev)` takes whatever the page global holds. An absent document
// is the development defaults in a development build and a throw in a production build; a present
// document is either accepted exactly (trimmed, otherwise unchanged) or refused with a
// `shell document: <subject> <reason>` Error, in both builds alike, and never replaced by a
// default. A production build also refuses the development database in any letter case.
//
// Each rejection row carries exactly one fault, and every row runs with isDev true and false.

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { resolveConnectionConfig } from './connectionConfig';
import { TARGET_KINDS, type TargetKind } from './shellDocument';
import { worldNameFor } from './worldTicket';

const DEV_URI = 'ws://127.0.0.1:3000';
const DEV_DB = 'monster-realm';
const E_ACUTE = String.fromCharCode(0xe9);
const DEL = String.fromCharCode(0x7f);
const BACKSLASH = String.fromCharCode(92);

/** A valid connection: every rejection row below changes exactly one thing about it. */
const GOOD = { uri: 'wss://play.example/', db: 'realm-one' } as const;

/** A valid single-player world: a `local` document names this machine and nothing else. */
const LOCAL = { uri: 'wss://127.0.0.1:4443/', db: 'realm-one', kind: 'local' } as const;

/** A valid connection naming `kind`. */
const goodFor = (kind: TargetKind) => (kind === 'local' ? LOCAL : { ...GOOD, kind });

type Subject =
  | '__MR_SHELL_CONFIG__'
  | 'connection'
  | 'connection.uri'
  | 'connection.db'
  | 'connection.kind'
  | 'connection.telemetry';

/** The thrown value of `fn`, or a marker object when it returns. */
function thrown(fn: () => unknown): unknown {
  try {
    const value = fn();
    return { returned: value };
  } catch (err) {
    return err;
  }
}

/** Assert `doc` is refused under `isDev` with an Error naming `subject` as the message prefix. */
function expectRefused(doc: unknown, isDev: boolean, subject: Subject): Error {
  const err = thrown(() => resolveConnectionConfig(doc, isDev));
  expect(err, `isDev=${isDev}: refused with an Error, not returned`).toBeInstanceOf(Error);
  const message = (err as Error).message;
  const prefix = `shell document: ${subject} `;
  expect(
    message.slice(0, prefix.length),
    `isDev=${isDev}: message ${JSON.stringify(message)}`,
  ).toBe(prefix);
  return err as Error;
}

const withConnection = (connection: unknown): unknown => ({ connection });
const withField = (key: string, value: unknown): unknown =>
  withConnection({ ...GOOD, [key]: value });

const REJECTED_URIS: readonly string[] = [
  '',
  '   ',
  'http://h',
  'https://h',
  '//h:3000',
  'h:3000',
  '/path',
  'ws:',
  'ws://',
  // `wss:` from here on: a `ws:` uri to the host `h` would be refused for its host alone.
  'wss:h',
  'wss:/h',
  'wss://u@h',
  'wss://u:p@h',
  'wss://@h',
  'wss://h?x=1',
  'wss://h/?',
  'wss://h#f',
  'wss://h/#',
  'wss://h/stdb',
  'wss://h:99999',
  'wss://h/a b/',
  'wss://h/a\tb/',
  `wss://h/a${DEL}b/`,
  `wss://h${BACKSLASH}x/`,
  'wss://h/a?b/',
  'ftp://h/',
  // A dot segment the URL parser would resolve away, so the SDK would dial another prefix.
  'wss://h/stdb/../',
  'wss://h/./',
  'wss://h/a/%2e%2e/',
  'wss://h/a/.%2E/',
  'wss://h/%2e/',
  // An empty authority: the URL parser would read `h` as the host, but the string names none.
  'wss:///h/',
];

const REJECTED_DBS: readonly string[] = ['', '   ', 'a b', 'a/b', 'a.b', 'a?b', `caf${E_ACUTE}`];

const REJECTED_KINDS: readonly unknown[] = [
  'Test',
  ' test',
  'public',
  '',
  1,
  null,
  undefined,
  'toString',
  'constructor',
  '__proto__',
];

type Row = readonly [label: string, make: () => unknown, subject: Subject];

const ROWS: readonly Row[] = [
  // The document itself.
  ['null', () => null, '__MR_SHELL_CONFIG__'],
  ['an array', () => [withConnection(GOOD)], '__MR_SHELL_CONFIG__'],
  ['a string', () => JSON.stringify(withConnection(GOOD)), '__MR_SHELL_CONFIG__'],
  ['a number', () => 7, '__MR_SHELL_CONFIG__'],
  ['a boolean', () => true, '__MR_SHELL_CONFIG__'],
  [
    'a function',
    () => Object.assign(() => undefined, { connection: { ...GOOD } }),
    '__MR_SHELL_CONFIG__',
  ],
  [
    'an unknown top-level key',
    () => ({ connection: { ...GOOD }, extra: 1 }),
    '__MR_SHELL_CONFIG__',
  ],
  [
    'an own __proto__ top-level key',
    () => JSON.parse(`{"connection":${JSON.stringify(GOOD)},"__proto__":{}}`),
    '__MR_SHELL_CONFIG__',
  ],
  [
    'a symbol top-level key',
    () => ({ connection: { ...GOOD }, [Symbol('extra')]: 1 }),
    '__MR_SHELL_CONFIG__',
  ],
  [
    'a non-enumerable unknown top-level key',
    () => Object.defineProperty({ connection: { ...GOOD } }, 'hidden', { value: 1 }),
    '__MR_SHELL_CONFIG__',
  ],
  // The connection object.
  ['connection missing', () => ({}), 'connection'],
  ['connection null', () => withConnection(null), 'connection'],
  ['connection an array', () => withConnection([GOOD.uri, GOOD.db]), 'connection'],
  ['connection a string', () => withConnection(GOOD.uri), 'connection'],
  ['connection inherited', () => Object.create({ connection: { ...GOOD } }), 'connection'],
  ['an unknown key in connection', () => withField('port', 3000), 'connection'],
  [
    'an own __proto__ key in connection',
    () => withConnection(JSON.parse(`{"uri":"${GOOD.uri}","db":"${GOOD.db}","__proto__":{}}`)),
    'connection',
  ],
  [
    'a symbol key in connection',
    () => withConnection({ ...GOOD, [Symbol('extra')]: 1 }),
    'connection',
  ],
  [
    'a non-enumerable unknown key in connection',
    () => withConnection(Object.defineProperty({ ...GOOD }, 'hidden', { value: 1 })),
    'connection',
  ],
  // uri.
  ['uri missing', () => withConnection({ db: GOOD.db }), 'connection.uri'],
  [
    'uri inherited',
    () => withConnection(Object.assign(Object.create({ uri: GOOD.uri }), { db: GOOD.db })),
    'connection.uri',
  ],
  ['uri a number', () => withField('uri', 3000), 'connection.uri'],
  ['uri null', () => withField('uri', null), 'connection.uri'],
  ['uri an object', () => withField('uri', { href: GOOD.uri }), 'connection.uri'],
  ...REJECTED_URIS.map(
    (uri): Row => [`uri ${JSON.stringify(uri)}`, () => withField('uri', uri), 'connection.uri'],
  ),
  // db.
  ['db missing', () => withConnection({ uri: GOOD.uri }), 'connection.db'],
  [
    'db inherited',
    () => withConnection(Object.assign(Object.create({ db: GOOD.db }), { uri: GOOD.uri })),
    'connection.db',
  ],
  ['db a number', () => withField('db', 42), 'connection.db'],
  ['db null', () => withField('db', null), 'connection.db'],
  ['db an object', () => withField('db', { name: GOOD.db }), 'connection.db'],
  ...REJECTED_DBS.map(
    (db): Row => [`db ${JSON.stringify(db)}`, () => withField('db', db), 'connection.db'],
  ),
  // kind.
  ...REJECTED_KINDS.map(
    (kind): Row => [
      `kind ${kind === undefined ? 'undefined (own key)' : JSON.stringify(kind)}`,
      () => withField('kind', kind),
      'connection.kind',
    ],
  ),
];

const ROW_CASES = ROWS.flatMap(([label, make, subject]) =>
  [true, false].map((isDev) => [label, isDev, make, subject] as const),
);

describe('resolveConnectionConfig refuses a malformed document in every build', () => {
  it.each(
    ROW_CASES,
  )('%s (isDev=%s) throws, naming its field, and never returns a default', (_label, isDev, make, subject) => {
    expectRefused(make(), isDev, subject);
  });

  it('accepts, in both builds, the base document every rejection row edits', () => {
    // The base the rows edit is itself accepted in both builds, so each row's throw is its fault.
    for (const isDev of [true, false]) {
      expect(resolveConnectionConfig(withConnection(GOOD), isDev)).toEqual({
        uri: GOOD.uri,
        db: GOOD.db,
        kind: isDev ? 'test' : 'private',
        fingerprint: undefined,
        telemetry: false,
        desktop: false,
      });
    }
  });
});

describe('resolveConnectionConfig accepts a valid document exactly', () => {
  const ACCEPTED_URIS = [
    'ws://127.0.0.1:3000',
    'wss://play.example',
    'wss://play.example:443/',
    'ws://[::1]:3000',
    'ws://localhost:3000',
    'wss://play.example/stdb/',
    'WSS://Play.Example/',
    `wss://play.example/a"b'c${BACKSLASH}d<e@f%g${E_ACUTE}/`,
    // Dots inside a segment that is not exactly `.` or `..`.
    'wss://play.example/a.b/',
    'wss://play.example/.../',
    'wss://play.example/.hidden/',
  ];

  it.each(ACCEPTED_URIS)('returns uri %j unchanged apart from the trim, in both builds', (uri) => {
    for (const isDev of [true, false]) {
      const result = resolveConnectionConfig(
        withConnection({ uri: `  ${uri}\t`, db: ' realm-one ', kind: 'official' }),
        isDev,
      );
      expect(result).toStrictEqual({
        uri,
        db: 'realm-one',
        kind: 'official',
        fingerprint: undefined,
        telemetry: false,
        desktop: false,
      });
    }
  });

  it('accepts a null-prototype document and connection', () => {
    const connection = Object.assign(Object.create(null) as object, GOOD);
    const doc = Object.assign(Object.create(null) as object, { connection });
    expect(resolveConnectionConfig(doc, false)).toStrictEqual({
      uri: GOOD.uri,
      db: GOOD.db,
      kind: 'private',
      fingerprint: undefined,
      telemetry: false,
      desktop: false,
    });
  });

  it.each([...TARGET_KINDS])('returns kind %s as given, in both builds', (kind) => {
    for (const isDev of [true, false]) {
      expect(resolveConnectionConfig(withConnection(goodFor(kind)), isDev).kind).toBe(kind);
    }
  });

  it('ignores an inherited kind: the build default is returned, never the inherited value', () => {
    for (const isDev of [true, false]) {
      const connection = Object.assign(Object.create({ kind: 'official' }) as object, GOOD);
      expect(resolveConnectionConfig(withConnection(connection), isDev)).toStrictEqual({
        uri: GOOD.uri,
        db: GOOD.db,
        kind: isDev ? 'test' : 'private',
        fingerprint: undefined,
        telemetry: false,
        desktop: false,
      });
    }
  });

  it('returns a new object, not the document`s connection', () => {
    const connection = { ...GOOD, kind: 'test' };
    const result = resolveConnectionConfig(withConnection(connection), true);
    expect(result).not.toBe(connection);
    expect(result).toStrictEqual({
      ...connection,
      fingerprint: undefined,
      telemetry: false,
      desktop: false,
    });
  });

  it('a production build accepts names that merely start with the development database, case kept', () => {
    for (const db of ['monster-realm-playtest', 'Monster-Realm-Playtest', 'monster-realm-old']) {
      expect(resolveConnectionConfig(withField('db', db), false).db).toBe(db);
    }
  });

  it('trims uri and db in both builds', () => {
    for (const isDev of [true, false]) {
      expect(
        resolveConnectionConfig(
          withConnection({ uri: '  wss://prod.example:3000  ', db: '  prod-realm  ' }),
          isDev,
        ),
      ).toStrictEqual({
        uri: 'wss://prod.example:3000',
        db: 'prod-realm',
        kind: isDev ? 'test' : 'private',
        fingerprint: undefined,
        telemetry: false,
        desktop: false,
      });
    }
  });
});

describe('resolveConnectionConfig with no document, and the kind default', () => {
  it('a development build with no document returns exactly the development target', () => {
    expect(resolveConnectionConfig(undefined, true)).toStrictEqual({
      uri: DEV_URI,
      db: DEV_DB,
      kind: 'test',
      fingerprint: undefined,
      telemetry: false,
      desktop: false,
    });
  });

  it('a production build with no document throws, naming the page global', () => {
    expectRefused(undefined, false, '__MR_SHELL_CONFIG__');
  });

  it('a valid document without kind resolves to test in development and private in production', () => {
    const doc = withConnection({ uri: 'wss://play.example/', db: 'realm-two' });
    expect(resolveConnectionConfig(doc, true).kind).toBe('test');
    expect(resolveConnectionConfig(doc, false).kind).toBe('private');
  });
});

describe('a production build refuses the development database in any letter case', () => {
  it.each([
    'monster-realm',
    'Monster-Realm',
    'MONSTER-REALM',
    '  monster-realm  ',
    '  Monster-Realm  ',
  ])('db %j throws in production, naming connection.db, and is accepted in development', (db) => {
    expectRefused(withField('db', db), false, 'connection.db');
    expect(resolveConnectionConfig(withField('db', db), true)).toStrictEqual({
      uri: GOOD.uri,
      db: db.trim(),
      kind: 'test',
      fingerprint: undefined,
      telemetry: false,
      desktop: false,
    });
  });
});

describe('resolveConnectionConfig error messages', () => {
  it('never carry a refused uri, db or kind value', () => {
    const cases: ReadonlyArray<readonly [unknown, Subject, readonly string[]]> = [
      [
        withField('uri', 'wss://user-SENTINELQ7:pw-SENTINELZ8@play.example/'),
        'connection.uri',
        ['SENTINELQ7', 'SENTINELZ8'],
      ],
      [withField('uri', 'wss://play.example/?token=SENTINELK3'), 'connection.uri', ['SENTINELK3']],
      [withField('uri', 'https://SENTINELH4.example/'), 'connection.uri', ['SENTINELH4']],
      [withField('db', 'realm SENTINELD9'), 'connection.db', ['SENTINELD9']],
      [withField('kind', 'kind-SENTINELK5'), 'connection.kind', ['SENTINELK5']],
    ];
    for (const [doc, subject, sentinels] of cases) {
      for (const isDev of [true, false]) {
        const { message } = expectRefused(doc, isDev, subject);
        for (const s of sentinels) {
          expect(message.includes(s), `isDev=${isDev}: ${JSON.stringify(message)} names ${s}`).toBe(
            false,
          );
        }
      }
    }
  });

  it('a production refusal of a valid-looking database names no other database', () => {
    const { message } = expectRefused(withField('db', 'Monster-Realm'), false, 'connection.db');
    expect(message.includes('Monster-Realm')).toBe(false);
    expect(message.includes('playtest')).toBe(false);
  });

  it('name an unknown key as the JSON of its first 32 characters', () => {
    const long = `k${'x'.repeat(39)}`;
    const top = expectRefused({ connection: { ...GOOD }, [long]: 1 }, true, '__MR_SHELL_CONFIG__');
    expect(top.message).toContain(JSON.stringify(long.slice(0, 32)));
    expect(top.message.includes(long.slice(0, 33))).toBe(false);

    const inner = expectRefused(withField('port', 1), false, 'connection');
    expect(inner.message).toContain('"port"');

    const sym = expectRefused(withConnection({ ...GOOD, [Symbol('k')]: 1 }), true, 'connection');
    expect(sym.message).toContain('"Symbol(k)"');
  });
});

describe('resolveConnectionConfig reads each field once and returns what it validated', () => {
  it('a uri accessor that changes after its first read resolves to the first value', () => {
    let reads = 0;
    const connection = { db: GOOD.db };
    Object.defineProperty(connection, 'uri', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 'wss://first.example/' : 'not a uri';
      },
    });
    expect(resolveConnectionConfig(withConnection(connection), false).uri).toBe(
      'wss://first.example/',
    );
    expect(reads).toBe(1);
  });

  it('reads connection, db and kind exactly once each', () => {
    const counts = { connection: 0, db: 0, kind: 0 };
    const connection = { uri: LOCAL.uri };
    Object.defineProperty(connection, 'db', {
      enumerable: true,
      get: () => {
        counts.db += 1;
        return counts.db === 1 ? 'realm-first' : 'monster-realm';
      },
    });
    Object.defineProperty(connection, 'kind', {
      enumerable: true,
      get: () => {
        counts.kind += 1;
        return counts.kind === 1 ? 'local' : 'nonsense';
      },
    });
    const doc = {};
    Object.defineProperty(doc, 'connection', {
      enumerable: true,
      get: () => {
        counts.connection += 1;
        return connection;
      },
    });
    expect(resolveConnectionConfig(doc, false)).toStrictEqual({
      uri: LOCAL.uri,
      db: 'realm-first',
      kind: 'local',
      fingerprint: undefined,
      telemetry: false,
      desktop: false,
    });
    expect(counts).toEqual({ connection: 1, db: 1, kind: 1 });
  });

  it('an accessor`s or a proxy trap`s own error propagates unchanged', () => {
    const boom = new Error('accessor refused');
    const connection = { db: GOOD.db };
    Object.defineProperty(connection, 'uri', {
      enumerable: true,
      get: () => {
        throw boom;
      },
    });
    expect(thrown(() => resolveConnectionConfig(withConnection(connection), true))).toBe(boom);

    const trap = new Error('ownKeys refused');
    const proxy = new Proxy(
      { connection: { ...GOOD } },
      {
        ownKeys: () => {
          throw trap;
        },
      },
    );
    expect(thrown(() => resolveConnectionConfig(proxy, true))).toBe(trap);
  });
});

describe('resolveConnectionConfig properties', () => {
  const DB_CHARSET = /^[A-Za-z0-9_-]+$/;

  it('for any db string: throws (naming connection.db) exactly when the trimmed value is outside the charset or, in production, is the development database; otherwise returns it trimmed', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(
            '',
            ' ',
            'monster-realm',
            'Monster-Realm',
            '  MONSTER-REALM  ',
            'monster-realm-playtest',
            'Monster-Realm-Playtest',
            'a.b',
            `caf${E_ACUTE}`,
          ),
          fc.string({ maxLength: 20 }),
          fc.string({ unit: 'binary', maxLength: 8 }),
          fc.stringMatching(/^[ \t]{0,2}[A-Za-z0-9_-]{1,16}[ \t]{0,2}$/),
        ),
        fc.boolean(),
        (db, isDev) => {
          const trimmed = db.trim();
          const refused = !DB_CHARSET.test(trimmed) || (!isDev && trimmed.toLowerCase() === DEV_DB);
          if (refused) {
            expectRefused(withField('db', db), isDev, 'connection.db');
          } else {
            expect(resolveConnectionConfig(withField('db', db), isDev).db).toBe(trimmed);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it('for any accepted document: the result is its trimmed uri and db and its kind or the build default', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          'wss://h.example',
          'wss://10.0.0.1:3000',
          'WSS://Host.Example:8443',
          'ws://127.0.0.1:3000',
          'WS://LocalHost:8443',
        ),
        // The origin a `local` document names instead: this machine.
        fc.constantFrom('ws://127.0.0.1:3000', 'WS://LocalHost:8443', 'wss://[::1]:4443'),
        fc.constantFrom('', '/', '/stdb/', '/a/b/'),
        fc.stringMatching(/^[A-Za-z0-9_-]{1,16}$/).filter((d) => d.toLowerCase() !== DEV_DB),
        fc.option(fc.constantFrom(...TARGET_KINDS), { nil: undefined }),
        fc.constantFrom('', ' ', '\t\n'),
        fc.boolean(),
        (origin, loopbackOrigin, path, db, kind, pad, isDev) => {
          const uri = `${kind === 'local' ? loopbackOrigin : origin}${path}`;
          const connection: Record<string, unknown> = {
            uri: `${pad}${uri}${pad}`,
            db: `${pad}${db}`,
          };
          if (kind !== undefined) connection.kind = kind;
          expect(resolveConnectionConfig(withConnection(connection), isDev)).toStrictEqual({
            uri,
            db,
            kind: kind ?? (isDev ? 'test' : 'private'),
            fingerprint: undefined,
            telemetry: false,
            desktop: false,
          });
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------------------
// The page's host (`host`) and the world's certificate fingerprint (`connection.fingerprint`).
// ---------------------------------------------------------------------------

const HOST_MESSAGE = 'shell document: host must be "desktop"';
const FP_TYPE_MESSAGE = 'shell document: connection.fingerprint must be a string';
const FP_SHAPE_MESSAGE =
  'shell document: connection.fingerprint must be 1 to 128 characters of A-Z, a-z, 0-9, "-" or "_"';

/** The message `doc` is refused with under `isDev`; fails the test when it is accepted. */
function refusalMessage(doc: unknown, isDev: boolean): string {
  const err = thrown(() => resolveConnectionConfig(doc, isDev));
  expect(err, `isDev=${isDev}: refused with an Error, not returned`).toBeInstanceOf(Error);
  return (err as Error).message;
}

describe('resolveConnectionConfig: host', () => {
  it('host "desktop" resolves desktop true with every kind, in both builds [lpw-24.7]', () => {
    for (const isDev of [true, false]) {
      for (const kind of TARGET_KINDS) {
        const connection = goodFor(kind);
        expect(resolveConnectionConfig({ connection, host: 'desktop' }, isDev)).toStrictEqual({
          ...connection,
          fingerprint: undefined,
          telemetry: false,
          desktop: true,
        });
      }
    }
  });

  it('a document with no host resolves desktop false [lpw-24.7]', () => {
    for (const isDev of [true, false]) {
      expect(resolveConnectionConfig(withConnection(LOCAL), isDev).desktop).toBe(false);
    }
  });

  it.each([
    ['"Desktop"', 'Desktop'],
    ['"DESKTOP"', 'DESKTOP'],
    ['" desktop"', ' desktop'],
    ['"desktop "', 'desktop '],
    ['"browser"', 'browser'],
    ['the empty string', ''],
    ['true', true],
    ['false', false],
    ['null', null],
    ['undefined as an own property', undefined],
    ['a number', 1],
    ['an object', { host: 'desktop' }],
    ['an array', ['desktop']],
  ])('host %s is refused with exactly the host message, in both builds [lpw-24.7]', (_label, host) => {
    for (const isDev of [true, false]) {
      expect(refusalMessage({ connection: { ...GOOD }, host }, isDev)).toBe(HOST_MESSAGE);
    }
  });

  it('a refused host value never appears in the message [lpw-24.7]', () => {
    expect(refusalMessage({ connection: { ...GOOD }, host: 'desk-SENTINELH7' }, false)).toBe(
      HOST_MESSAGE,
    );
  });

  it('an inherited host is ignored: desktop false [lpw-24.7]', () => {
    const doc = Object.assign(Object.create({ host: 'desktop' }) as object, {
      connection: { ...GOOD },
    });
    expect(resolveConnectionConfig(doc, false).desktop).toBe(false);
  });

  it('reads host exactly once and resolves its first value [lpw-24.7]', () => {
    let reads = 0;
    const doc = { connection: { ...GOOD } };
    Object.defineProperty(doc, 'host', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 'desktop' : 'browser';
      },
    });
    expect(resolveConnectionConfig(doc, false).desktop).toBe(true);
    expect(reads).toBe(1);
  });

  it('a host key inside connection is refused as an unknown connection key [lpw-24.7]', () => {
    expectRefused(withField('host', 'desktop'), false, 'connection');
  });
});

describe('resolveConnectionConfig: connection.fingerprint', () => {
  const CHARSET_128 = `${'A'.repeat(32)}${'z'.repeat(32)}${'0123456789'.repeat(6)}-_${'q'.repeat(2)}`;

  it.each([
    ['one character', 'a'],
    ['every allowed character class', 'Az09-_'],
    ['128 characters', CHARSET_128],
  ])('accepts %s verbatim with every kind, in both builds [lpw-24.1]', (_label, fingerprint) => {
    expect(CHARSET_128).toHaveLength(128);
    for (const isDev of [true, false]) {
      for (const kind of TARGET_KINDS) {
        const connection = { ...goodFor(kind), fingerprint };
        expect(resolveConnectionConfig(withConnection(connection), isDev)).toStrictEqual({
          ...connection,
          telemetry: false,
          desktop: false,
        });
      }
    }
  });

  it('accepts a fingerprint beside host "desktop" [lpw-24.1]', () => {
    expect(
      resolveConnectionConfig(
        { connection: { ...LOCAL, fingerprint: 'Fp_9-xyz' }, host: 'desktop' },
        false,
      ),
    ).toStrictEqual({
      ...LOCAL,
      fingerprint: 'Fp_9-xyz',
      telemetry: false,
      desktop: true,
    });
  });

  it.each([
    ['a number', 7],
    ['null', null],
    ['undefined as an own property', undefined],
    ['true', true],
    ['an object', { value: 'abc' }],
    ['an array', ['abc']],
  ])('a fingerprint that is %s is refused with exactly the string message [lpw-24.1]', (_label, fingerprint) => {
    for (const isDev of [true, false]) {
      expect(refusalMessage(withField('fingerprint', fingerprint), isDev)).toBe(FP_TYPE_MESSAGE);
    }
  });

  it.each([
    ['the empty string', ''],
    ['129 characters', `${CHARSET_128}a`],
    ['a leading space (no trim)', ' abc'],
    ['a trailing space (no trim)', 'abc '],
    ['a trailing newline (no trim)', `abc${String.fromCharCode(10)}`],
    ['a dot', 'a.b'],
    ['a plus', 'a+b'],
    ['a slash', 'a/b'],
    ['an equals sign', 'abc='],
    ['a colon', 'sha256:abc'],
    ['a non-ASCII letter', `caf${E_ACUTE}`],
  ])('a fingerprint holding %s is refused with exactly the shape message [lpw-24.1]', (_label, fingerprint) => {
    for (const isDev of [true, false]) {
      expect(refusalMessage(withField('fingerprint', fingerprint), isDev)).toBe(FP_SHAPE_MESSAGE);
    }
  });

  it('a refused fingerprint value never appears in the message [lpw-24.1]', () => {
    expect(refusalMessage(withField('fingerprint', 'fp.SENTINELF2'), true)).toBe(FP_SHAPE_MESSAGE);
  });

  it('an inherited fingerprint is ignored: undefined [lpw-24.1]', () => {
    const connection = Object.assign(Object.create({ fingerprint: 'abc' }) as object, GOOD);
    expect(resolveConnectionConfig(withConnection(connection), false).fingerprint).toBeUndefined();
  });

  it('reads connection.fingerprint exactly once and resolves its first value [lpw-24.1]', () => {
    let reads = 0;
    const connection = { ...GOOD };
    Object.defineProperty(connection, 'fingerprint', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 'first-fp' : 'not a fingerprint';
      },
    });
    expect(resolveConnectionConfig(withConnection(connection), false).fingerprint).toBe('first-fp');
    expect(reads).toBe(1);
  });

  it('a top-level fingerprint key is refused as an unknown document key [lpw-24.1]', () => {
    expectRefused({ connection: { ...GOOD }, fingerprint: 'abc' }, false, '__MR_SHELL_CONFIG__');
  });
});

// ---------------------------------------------------------------------------
// Transport: a `ws:` uri is accepted for a loopback host only; `wss:` for any host.
// ---------------------------------------------------------------------------

const PLAIN_WS_MESSAGE =
  'shell document: connection.uri must be wss: unless its host is a loopback address; ' +
  'a ws: connection is not encrypted';
const PIN = 'a1b2c3d4'.repeat(8);

const PLAIN_BEYOND_LOOPBACK: readonly string[] = [
  'ws://192.168.1.5:3000',
  'WS://192.168.1.5:3000',
  'ws://example.com',
  'ws://localhost.',
  'ws://0.0.0.0',
  'ws://[::ffff:127.0.0.1]',
  'ws://127.0.0.1.example.com',
  'ws://foo.localhost',
  'ws://[::]',
  'ws://10.0.0.1/path/',
];

describe('resolveConnectionConfig: a ws: uri needs a loopback host', () => {
  it.each(
    PLAIN_BEYOND_LOOPBACK,
  )('[lpw-18.4] %s is refused with the transport reason alone, in both builds', (uri) => {
    for (const isDev of [true, false]) {
      expect(refusalMessage(withField('uri', uri), isDev)).toBe(PLAIN_WS_MESSAGE);
    }
  });

  it('[lpw-18.4] a fingerprint and the desktop host do not admit a ws: uri to a LAN address', () => {
    const connection = { uri: 'ws://192.168.1.5:3000', db: GOOD.db, fingerprint: PIN };
    for (const isDev of [true, false]) {
      expect(refusalMessage({ connection, host: 'desktop' }, isDev)).toBe(PLAIN_WS_MESSAGE);
    }
  });

  it.each([
    'ws://127.0.0.1:3000',
    'ws://localhost:3000',
    'WS://LOCALHOST',
    'ws://[::1]:3000',
    'ws://127.9.8.7',
    'ws://127.1',
    'ws://0x7f.1',
  ])('[lpw-18.4] the loopback uri %s is accepted as written, in both builds', (uri) => {
    for (const isDev of [true, false]) {
      expect(resolveConnectionConfig(withField('uri', uri), isDev).uri).toBe(uri);
    }
  });

  it('[lpw-18.4] a ws: uri to a dotted IPv4 address is accepted exactly when it starts with 127', () => {
    const octet = fc.integer({ min: 0, max: 255 });
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(127), octet),
        octet,
        octet,
        octet,
        fc.boolean(),
        (a, b, c, d, isDev) => {
          const doc = withField('uri', `ws://${a}.${b}.${c}.${d}:3000`);
          if (a === 127) {
            expect(resolveConnectionConfig(doc, isDev).uri).toBe(`ws://127.${b}.${c}.${d}:3000`);
          } else {
            expect(refusalMessage(doc, isDev)).toBe(PLAIN_WS_MESSAGE);
          }
        },
      ),
    );
  });
});

describe('resolveConnectionConfig and worldNameFor share one loopback rule', () => {
  const HOSTS: readonly (readonly [host: string, loopback: boolean])[] = [
    ['localhost', true],
    ['LOCALHOST', true],
    ['127.0.0.1', true],
    ['127.0.0.2', true],
    ['127.255.255.254', true],
    ['[::1]', true],
    ['0.0.0.0', false],
    ['10.0.0.5', false],
    ['192.168.1.20', false],
    ['169.254.1.1', false],
    ['example.com', false],
    ['localhost.example.com', false],
    ['127.0.0.1.example.com', false],
    ['[::ffff:127.0.0.1]', false],
    ['[fe80::1]', false],
  ];

  /** Whether worldTicket.ts takes `host` for loopback: only there has a `local` world a name. */
  const namedAsLocal = (host: string): boolean =>
    worldNameFor({ kind: 'local', uri: `ws://${host}:3000`, db: GOOD.db, fingerprint: PIN }) !==
    undefined;

  /** Assert a `ws:` uri to `host` is accepted exactly when `loopback`, and a `wss:` one always. */
  function expectTransport(host: string, loopback: boolean, isDev: boolean): void {
    const plain = `ws://${host}:3000`;
    const doc = withField('uri', plain);
    if (loopback) expect(resolveConnectionConfig(doc, isDev).uri).toBe(plain);
    else expect(refusalMessage(doc, isDev)).toBe(PLAIN_WS_MESSAGE);
    const secure = `wss://${host}:3000`;
    expect(resolveConnectionConfig(withField('uri', secure), isDev).uri).toBe(secure);
  }

  it.each(HOSTS)('[lpw-18.4] host %s: loopback is %s to both, in both builds', (host, loopback) => {
    expect(namedAsLocal(host)).toBe(loopback);
    for (const isDev of [true, false]) expectTransport(host, loopback, isDev);
  });

  it('[lpw-18.4] for any of those hosts and any IPv4 address, both give the same answer', () => {
    const octet = fc.integer({ min: 0, max: 255 });
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(...HOSTS.map(([host]) => host)),
          fc
            .tuple(fc.oneof(fc.constantFrom(126, 127, 128), octet), octet, octet, octet)
            .map((quad) => quad.join('.')),
        ),
        fc.boolean(),
        (host, isDev) => {
          expectTransport(host, namedAsLocal(host), isDev);
        },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// The player's telemetry setting (`connection.telemetry`), and where a `local` world may be.
// ---------------------------------------------------------------------------

const OTHER_KINDS = TARGET_KINDS.filter((kind) => kind !== 'local');

describe('resolveConnectionConfig: connection.telemetry', () => {
  it.each([
    'ws://127.0.0.1:3000',
    'wss://127.0.0.1:4443/',
    'ws://127.9.8.7:3000',
    'ws://localhost:3000',
    'wss://LocalHost/',
    'wss://[::1]:4443/',
  ])('[lpw-16.1] a local document on %s resolves telemetry true with "on" and false without, in both builds', (uri) => {
    const connection = { ...LOCAL, uri };
    const resolved = { ...connection, fingerprint: undefined, desktop: false };
    for (const isDev of [true, false]) {
      expect(
        resolveConnectionConfig(withConnection({ ...connection, telemetry: 'on' }), isDev),
      ).toStrictEqual({ ...resolved, telemetry: true });
      expect(resolveConnectionConfig(withConnection(connection), isDev)).toStrictEqual({
        ...resolved,
        telemetry: false,
      });
    }
  });

  it('[lpw-16.1] an inherited telemetry is not read: false', () => {
    const connection = Object.assign(Object.create({ telemetry: 'on' }) as object, LOCAL);
    expect(resolveConnectionConfig(withConnection(connection), false).telemetry).toBe(false);
  });

  it('[lpw-16.1] reads connection.telemetry exactly once and resolves its first value', () => {
    let reads = 0;
    const connection = { ...LOCAL };
    Object.defineProperty(connection, 'telemetry', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 'on' : 'off';
      },
    });
    expect(resolveConnectionConfig(withConnection(connection), false).telemetry).toBe(true);
    expect(reads).toBe(1);
  });

  it.each([
    ['true', true],
    ['"off"', 'off'],
    ['"ON"', 'ON'],
    ['"on " (no trim)', 'on '],
    ['the empty string', ''],
    ['the number 1', 1],
    ['null', null],
    ['undefined as an own property', undefined],
    ['an array holding "on"', ['on']],
    ['an object', {}],
  ])('[lpw-16.2] telemetry %s is refused with every kind, in both builds', (_label, telemetry) => {
    for (const isDev of [true, false]) {
      for (const kind of TARGET_KINDS) {
        const doc = withConnection({ ...goodFor(kind), telemetry });
        expect(expectRefused(doc, isDev, 'connection.telemetry').message, kind).toContain(
          'must be "on"',
        );
      }
    }
  });

  it.each([
    ...OTHER_KINDS.map((kind) => [`with kind ${kind}`, { kind }] as const),
    ['with no kind', {}] as const,
  ])('[lpw-16.2] telemetry "on" %s is refused, on loopback and on a remote host, in both builds', (_label, named) => {
    for (const isDev of [true, false]) {
      for (const uri of [LOCAL.uri, GOOD.uri]) {
        const doc = withConnection({ uri, db: GOOD.db, ...named, telemetry: 'on' });
        expect(expectRefused(doc, isDev, 'connection.telemetry').message, uri).toContain(
          'only with kind local',
        );
      }
    }
  });

  it('[lpw-16.2] any telemetry value but "on" is refused, whatever the kind and the build', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.anything()).filter((value) => value !== 'on'),
        fc.constantFrom(...TARGET_KINDS),
        fc.boolean(),
        (telemetry, kind, isDev) => {
          const doc = withConnection({ ...goodFor(kind), telemetry });
          expectRefused(doc, isDev, 'connection.telemetry');
        },
      ),
    );
  });

  it('[lpw-16.2] a refused telemetry value never appears in the message', () => {
    const doc = withConnection({ ...LOCAL, telemetry: 'on-SENTINELT4' });
    expect(expectRefused(doc, false, 'connection.telemetry').message).not.toContain('SENTINELT4');
  });
});

describe('resolveConnectionConfig: a local document names a loopback host', () => {
  const REMOTE_URIS = [
    'wss://play.example/',
    'wss://10.0.0.5/',
    'wss://localhost.example/',
    'wss://127.0.0.1.example/',
    'wss://0.0.0.0:4443/',
    'wss://[::2]/',
  ];

  it.each(REMOTE_URIS)('[lpw-16.2] kind local on %s is refused, in both builds', (uri) => {
    for (const isDev of [true, false]) {
      const doc = withConnection({ ...LOCAL, uri });
      expect(expectRefused(doc, isDev, 'connection.kind').message).toContain('loopback');
    }
  });

  it.each(
    REMOTE_URIS,
  )('[lpw-16.2] kind local on %s is refused for its host with telemetry "on" too', (uri) => {
    for (const isDev of [true, false]) {
      const doc = withConnection({ ...LOCAL, uri, telemetry: 'on' });
      expect(expectRefused(doc, isDev, 'connection.kind').message).toContain('loopback');
    }
  });

  it.each(REMOTE_URIS)('[lpw-16.2] %s stays accepted with every other kind', (uri) => {
    for (const isDev of [true, false]) {
      for (const kind of OTHER_KINDS) {
        const resolved = resolveConnectionConfig(withConnection({ ...GOOD, uri, kind }), isDev);
        expect([resolved.uri, resolved.kind]).toEqual([uri, kind]);
      }
    }
  });

  it('[lpw-16.2] a refused host never appears in the message', () => {
    const doc = withConnection({ ...LOCAL, uri: 'wss://sentinelh8.example/' });
    const { message } = expectRefused(doc, false, 'connection.kind');
    expect(message.toLowerCase()).not.toContain('sentinelh8');
  });

  it('[lpw-16.2] for any IPv4 address, kind local is accepted exactly when it starts with 127', () => {
    const octet = fc.integer({ min: 0, max: 255 });
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(126, 127, 128), octet),
        octet,
        octet,
        octet,
        fc.boolean(),
        (a, b, c, d, isDev) => {
          const uri = `wss://${a}.${b}.${c}.${d}:4443/`;
          const doc = withConnection({ ...LOCAL, uri });
          if (a === 127) expect(resolveConnectionConfig(doc, isDev).uri).toBe(uri);
          else expectRefused(doc, isDev, 'connection.kind');
        },
      ),
    );
  });
});

describe('resolveConnectionConfig: a wss: uri needs no fingerprint', () => {
  it('[lpw-18.5] wss://play.example/ with no fingerprint resolves with none, in both builds', () => {
    for (const isDev of [true, false]) {
      expect(
        resolveConnectionConfig(
          { connection: { uri: 'wss://play.example/', db: 'realm-one' }, host: 'desktop' },
          isDev,
        ),
      ).toStrictEqual({
        uri: 'wss://play.example/',
        db: 'realm-one',
        kind: isDev ? 'test' : 'private',
        fingerprint: undefined,
        telemetry: false,
        desktop: true,
      });
    }
  });

  it.each(
    PLAIN_BEYOND_LOOPBACK.map((uri) => uri.replace(/^ws/i, 'wss')),
  )('[lpw-18.5] %s is accepted with and without a fingerprint, in both builds', (uri) => {
    for (const isDev of [true, false]) {
      const bare = resolveConnectionConfig(withField('uri', uri), isDev);
      expect([bare.uri, bare.fingerprint]).toEqual([uri, undefined]);
      const pinned = resolveConnectionConfig(
        withConnection({ ...GOOD, uri, fingerprint: PIN }),
        isDev,
      );
      expect([pinned.uri, pinned.fingerprint]).toEqual([uri, PIN]);
    }
  });
});
