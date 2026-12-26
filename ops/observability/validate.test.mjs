// validate.test.mjs — the judgement of the ingest's origin answers (lpw-16.5): which requests the
// check makes, and that it passes an ingest that answers right and fails each kind that does not.
//
// The ingests here are functions `(origin, method) => { allowOrigin, vary, otherAccessControl }`.
// The real one is asked by `just observability-validate`, which needs docker; this file does not.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DESKTOP_ORIGIN, ingestOriginFailures, ingestOriginProbes } from './validate.mjs';

const CONFIGURED = 'https://play.example.test';
const EVIL = 'https://evil.example';
const METHODS = ['OPTIONS', 'POST'];

/** The origins no page of ours has that must be asked about whatever is configured. */
const FIXED_HOSTILE = ['mr://app.evil', 'evilmr://app', 'MR://APP', 'null', '*', EVIL];
const hostileTo = (configured) => [
  `${configured}.evil.example`,
  `evil${configured}`,
  configured.toUpperCase(),
  ...FIXED_HOSTILE,
];

/** A request as text; no Origin at all differs from the Origin `null`. */
const keyOf = ({ origin, method }) => JSON.stringify([origin ?? 0, method]);

/** An ingest that answers right but for what `wrong` replaces. */
const ingest =
  (allow, { vary = ['Origin'], other = [] } = {}) =>
  (origin, method) => ({
    allowOrigin: allow(origin),
    vary,
    otherAccessControl: [
      ...(method === 'OPTIONS'
        ? ['access-control-allow-methods', 'access-control-allow-headers']
        : []),
      ...other,
    ],
  });

const allowOnly =
  (...allowed) =>
  (origin) =>
    allowed.includes(origin) ? [origin] : [];

const correctIngest = (configured) => ingest(allowOnly(configured, DESKTOP_ORIGIN));

const answersOf = (configured, asked) =>
  ingestOriginProbes(configured).map(({ origin, method }) => ({
    origin,
    method,
    ...asked(origin, method),
  }));

/** Some line is about `origin` asked with `method`, for each method. */
function assertNamed(lines, origin) {
  for (const method of METHODS) {
    assert.ok(
      lines.some((line) => line.includes(origin) && line.includes(method)),
      `no line names ${method} from ${origin}: ${JSON.stringify(lines)}`,
    );
  }
}

test('[lpw-16.5] the desktop page origin is mr://app', () => {
  assert.equal(DESKTOP_ORIGIN, 'mr://app');
});

for (const configured of [CONFIGURED, 'https://localhost:5173']) {
  test(`[lpw-16.5] both methods are asked from every origin that matters for ${configured}`, () => {
    const asked = new Set(ingestOriginProbes(configured).map(keyOf));
    for (const origin of [configured, DESKTOP_ORIGIN, undefined, ...hostileTo(configured)]) {
      for (const method of METHODS) {
        assert.ok(asked.has(keyOf({ origin, method })), `${method} from ${origin} is not asked`);
      }
    }
  });
}

test("[lpw-16.5] with '*' configured the desktop page, no Origin and the hostile origins are still asked", () => {
  const asked = new Set(ingestOriginProbes('*').map(keyOf));
  const hostile = FIXED_HOSTILE.filter((origin) => origin !== '*');
  for (const origin of [DESKTOP_ORIGIN, undefined, ...hostile]) {
    for (const method of METHODS) {
      assert.ok(asked.has(keyOf({ origin, method })), `${method} from ${origin} is not asked`);
    }
  }
});

for (const configured of [CONFIGURED, '*']) {
  test(`[lpw-16.5] an ingest that answers each page with its own origin passes for ${configured}`, () => {
    assert.deepEqual(
      ingestOriginFailures(configured, answersOf(configured, correctIngest(configured))),
      [],
    );
  });
}

test("[lpw-16.5] with '*' configured an ingest need not allow the origin '*'", () => {
  const asked = ingest(allowOnly(DESKTOP_ORIGIN));
  assert.deepEqual(ingestOriginFailures('*', answersOf('*', asked)), []);
});

test('[lpw-16.5] a Vary that names Origin among others, in any case, on any line, passes', () => {
  for (const vary of [['Accept-Encoding, origin'], ['Accept-Encoding', 'ORIGIN']]) {
    const asked = ingest(allowOnly(CONFIGURED, DESKTOP_ORIGIN), { vary });
    assert.deepEqual(ingestOriginFailures(CONFIGURED, answersOf(CONFIGURED, asked)), []);
  }
});

const ALLOWED = [CONFIGURED, DESKTOP_ORIGIN];
const right = allowOnly(...ALLOWED);
const reflect = (origin) => (origin === undefined ? [] : [origin]);
/** Allows, by reflecting it, an origin that `matches` one of the allowed ones. */
const reflectWhen = (matches) => (origin) =>
  origin !== undefined && ALLOWED.some((allowed) => matches(origin, allowed)) ? [origin] : [];

/** Each wrong ingest and the origins it answers wrong that a line must name. */
const WRONG = [
  ['reflects any Origin', ingest(reflect), [EVIL, 'null', '*']],
  ["answers '*' to everyone", ingest(() => ['*']), [EVIL, ...ALLOWED]],
  ['answers the configured origin to everyone', ingest(() => [CONFIGURED]), [EVIL, DESKTOP_ORIGIN]],
  ['answers the allowed origin twice', ingest((o) => right(o).flatMap((v) => [v, v])), ALLOWED],
  [
    'matches by prefix',
    ingest(reflectWhen((origin, allowed) => origin.startsWith(allowed))),
    [`${CONFIGURED}.evil.example`, 'mr://app.evil'],
  ],
  [
    'matches by suffix',
    ingest(reflectWhen((origin, allowed) => origin.endsWith(allowed))),
    [`evil${CONFIGURED}`, 'evilmr://app'],
  ],
  [
    'ignores case',
    ingest(reflectWhen((origin, allowed) => origin.toLowerCase() === allowed)),
    [CONFIGURED.toUpperCase(), 'MR://APP'],
  ],
  ['sends no Vary', ingest(right, { vary: [] }), [...ALLOWED, EVIL]],
  [
    'sends a Vary without Origin',
    ingest(right, { vary: ['Accept-Encoding, X-Origin'] }),
    [...ALLOWED, EVIL],
  ],
  [
    'allows credentials',
    ingest(right, { other: ['access-control-allow-credentials'] }),
    [...ALLOWED, EVIL],
  ],
  ["answers 'null' to 'null'", ingest((o) => (o === 'null' ? ['null'] : right(o))), ['null']],
  ['allows the configured origin alone', ingest(allowOnly(CONFIGURED)), [DESKTOP_ORIGIN]],
  ['allows the desktop page alone', ingest(allowOnly(DESKTOP_ORIGIN)), [CONFIGURED]],
];

for (const [what, asked, offending] of WRONG) {
  test(`[lpw-16.5] an ingest that ${what} fails`, () => {
    const lines = ingestOriginFailures(CONFIGURED, answersOf(CONFIGURED, asked));
    for (const origin of offending) assertNamed(lines, origin);
  });
}

const WRONG_FOR_ANY = [
  ["answers '*' to everyone", ingest(() => ['*']), [EVIL, 'null', DESKTOP_ORIGIN]],
  ['reflects any Origin', ingest(reflect), [EVIL, 'null']],
  ["allows the origin '*' alone", ingest(allowOnly('*')), [DESKTOP_ORIGIN]],
];

for (const [what, asked, offending] of WRONG_FOR_ANY) {
  test(`[lpw-16.5] with '*' configured an ingest that ${what} fails`, () => {
    const lines = ingestOriginFailures('*', answersOf('*', asked));
    for (const origin of offending) assertNamed(lines, origin);
  });
}

test('[lpw-16.5] an ingest that allows an origin to a request with none fails', () => {
  const asked = ingest((origin) => (origin === undefined ? [CONFIGURED] : right(origin)));
  assert.notDeepEqual(ingestOriginFailures(CONFIGURED, answersOf(CONFIGURED, asked)), []);
});

test('[lpw-16.5] one wrong answer among right ones is the only one reported', () => {
  const answers = answersOf(CONFIGURED, correctIngest(CONFIGURED)).map((answer) =>
    answer.origin === EVIL && answer.method === 'POST'
      ? { ...answer, allowOrigin: [EVIL] }
      : answer,
  );
  const lines = ingestOriginFailures(CONFIGURED, answers);
  assert.ok(lines.length > 0, 'the wrong answer is reported');
  for (const line of lines) {
    assert.ok(line.includes(EVIL) && line.includes('POST'), `about another request: ${line}`);
  }
});

test('[lpw-16.5] no answers at all fail', () => {
  assert.notDeepEqual(ingestOriginFailures(CONFIGURED, []), []);
  assert.notDeepEqual(ingestOriginFailures('*', []), []);
});

test('[lpw-16.5] answers that miss any one probe fail', () => {
  const answers = answersOf(CONFIGURED, correctIngest(CONFIGURED));
  for (const probe of ingestOriginProbes(CONFIGURED)) {
    const rest = answers.filter((answer) => keyOf(answer) !== keyOf(probe));
    const lines = ingestOriginFailures(CONFIGURED, rest);
    assert.ok(
      lines.some((line) => line.includes(probe.origin ?? '') && line.includes(probe.method)),
      `the missing ${keyOf(probe)} is not reported: ${JSON.stringify(lines)}`,
    );
  }
});

test('[lpw-16.5] an extra answer does not hide a missing one', () => {
  const asked = correctIngest(CONFIGURED);
  const other = 'https://other.example';
  const missing = keyOf({ origin: DESKTOP_ORIGIN, method: 'POST' });
  const answers = [
    ...answersOf(CONFIGURED, asked).filter((answer) => keyOf(answer) !== missing),
    { origin: other, method: 'POST', ...asked(other, 'POST') },
  ];
  const lines = ingestOriginFailures(CONFIGURED, answers);
  assert.ok(
    lines.some((line) => line.includes(DESKTOP_ORIGIN) && line.includes('POST')),
    `the missing answer is not reported: ${JSON.stringify(lines)}`,
  );
});
