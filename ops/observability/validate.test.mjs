// validate.test.mjs — the judgement of the ingest's origin answers: which requests the check
// makes, and that it passes an ingest that answers right and fails each kind that does not.
//
// The ingests here are functions `(origin, method) => { allowOrigin, vary, otherAccessControl }`.
// The real one is asked by `just observability-validate`, which needs docker; this file does not.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DESKTOP_ORIGIN,
  INGEST_CHECK_ORIGINS,
  ingestCheckFailures,
  ingestOriginFailures,
  ingestOriginProbes,
  ingestReachFailures,
  UPSTREAM_ORIGIN,
} from './validate.mjs';

const CONFIGURED = 'https://play.example.test';
const EVIL = 'https://evil.example';
const METHODS = ['OPTIONS', 'POST'];

/** An Origin header holding a list whose first entry is an allowed origin. */
const LISTED = `mr://app, ${EVIL}`;
/** Texts that hold the desktop page's origin and are not it. */
const NEAR_DESKTOP = ['mr://app/', 'mr://app:443', LISTED];

/** The origins no page of ours has that must be asked about whatever is configured. */
const FIXED_HOSTILE = [
  'mr://app.evil',
  'evilmr://app',
  'MR://APP',
  'null',
  '*',
  EVIL,
  ...NEAR_DESKTOP,
];
const hostileTo = (configured) => [
  `${configured}.evil.example`,
  `evil${configured}`,
  configured.toUpperCase(),
  `${configured}/`,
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

for (const [configured, origins] of [
  [CONFIGURED, [...NEAR_DESKTOP, `${CONFIGURED}/`]],
  ['*', NEAR_DESKTOP],
]) {
  for (const origin of origins) {
    test(`[lpw-16.5] with ${configured} configured an ingest that also allows '${origin}' fails`, () => {
      const asked = ingest(allowOnly(configured, DESKTOP_ORIGIN, origin));
      const lines = ingestOriginFailures(configured, answersOf(configured, asked));
      assertNamed(lines, origin);
      for (const line of lines) assert.ok(line.includes(origin), `about another origin: ${line}`);
    });
  }
}

test('[lpw-16.5] an ingest that answers the first entry of a listed Origin fails', () => {
  const asked = ingest((origin) => (origin === LISTED ? [DESKTOP_ORIGIN] : right(origin)));
  const lines = ingestOriginFailures(CONFIGURED, answersOf(CONFIGURED, asked));
  assertNamed(lines, LISTED);
  for (const line of lines) assert.ok(line.includes(LISTED), `about another origin: ${line}`);
});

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

const RIGHT_REACH = {
  OPTIONS: { status: 204, allowHeaders: ['content-type'] },
  POST: { status: 200, upstream: true },
};

/** The right answers, each with the status and upstream that `reach` gives its request. */
const reachAnswers = (reach) =>
  answersOf(CONFIGURED, (origin, method) => ({
    ...correctIngest(CONFIGURED)(origin, method),
    ...reach(origin, method),
  }));

/** Right for every request but the one from `origin` with `method`, which gets `wrong`. */
const reachAnswersBut = (origin, method, wrong) =>
  reachAnswers((o, m) => (o === origin && m === method ? wrong : RIGHT_REACH[m]));

test('[lpw-16.5] preflights answered 204 and exports the upstream answered 200 reach', () => {
  assert.deepEqual(ingestReachFailures(reachAnswers((_origin, method) => RIGHT_REACH[method])), []);
});

test('[lpw-16.5] a preflight answered 204 need not come from the upstream', () => {
  const answers = reachAnswers((_origin, method) =>
    method === 'OPTIONS' ? { ...RIGHT_REACH.OPTIONS, upstream: false } : RIGHT_REACH.POST,
  );
  assert.deepEqual(ingestReachFailures(answers), []);
});

/** Each wrong answer: the method, what it met, and the status its line must hold, if any. */
const WRONG_REACH = [
  ['a preflight answered 403', 'OPTIONS', { status: 403, upstream: false }, '403'],
  ['a preflight the upstream answered 200', 'OPTIONS', { status: 200, upstream: true }, '200'],
  ['a POST answered 502', 'POST', { status: 502, upstream: false }, '502'],
  ['a POST answered 200 by another', 'POST', { status: 200, upstream: false }, '200'],
  ['a POST answered 204', 'POST', { status: 204, upstream: true }, '204'],
  ['a POST with no status', 'POST', { upstream: true }, ''],
];

for (const [what, method, wrong, status] of WRONG_REACH) {
  test(`[lpw-16.5] ${what} fails, and is the only answer reported`, () => {
    // No other probe's origin holds this one, so a line that holds it is about this request.
    const origin = 'mr://app.evil';
    const lines = ingestReachFailures(reachAnswersBut(origin, method, wrong));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    for (const part of [method, origin, status]) {
      assert.ok(lines[0].includes(part), `'${part}' is not named: ${lines[0]}`);
    }
  });
}

test('[lpw-16.5] every answer that does not reach has a line of its own', () => {
  const answers = reachAnswers(() => ({ status: 500, upstream: false }));
  assert.equal(ingestReachFailures(answers).length, answers.length);
});

for (const method of METHODS) {
  test(`[lpw-16.5] a wrong ${method} answer to a request without an Origin says no Origin`, () => {
    const wrong = { status: 502, upstream: false };
    const lines = ingestReachFailures(reachAnswersBut(undefined, method, wrong));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.ok(lines[0].includes('no Origin') && lines[0].includes(method), lines[0]);
  });
}

test('[lpw-16.5] what is not an array of answers has no reach failures', () => {
  for (const answers of [undefined, null, { status: 502 }]) {
    assert.deepEqual(ingestReachFailures(answers), []);
  }
});

test('[lpw-16.5] the check runs the ingest with any origin and with an https origin configured', () => {
  assert.ok(Array.isArray(INGEST_CHECK_ORIGINS));
  assert.ok(INGEST_CHECK_ORIGINS.includes('*'), "'*' is not checked");
  assert.ok(
    INGEST_CHECK_ORIGINS.some((origin) => origin.startsWith('https://')),
    'no https origin is checked',
  );
});

test('[lpw-16.5] the configured origins checked are non-empty texts, none twice', () => {
  for (const origin of INGEST_CHECK_ORIGINS) {
    assert.equal(typeof origin, 'string');
    assert.notEqual(origin, '');
  }
  assert.equal(new Set(INGEST_CHECK_ORIGINS).size, INGEST_CHECK_ORIGINS.length);
});

test('[lpw-16.5] the configured origins checked cannot be changed', () => {
  assert.ok(Object.isFrozen(INGEST_CHECK_ORIGINS));
});

/** A preflight from the desktop page answered 204 with its origin allowed, but for `change`. */
const preflight = (change) => ({
  origin: DESKTOP_ORIGIN,
  method: 'OPTIONS',
  status: 204,
  upstream: false,
  allowOrigin: [DESKTOP_ORIGIN],
  ...change,
});

/** Each `allowHeaders` that does not allow the header an export needs. */
const NO_CONTENT_TYPE = [
  ['no header', { allowHeaders: [] }],
  ['another header', { allowHeaders: ['x-other'] }],
  ['headers whose names only hold it', { allowHeaders: ['x-content-type, content-type-x'] }],
  ['headers it does not say', {}],
  ['headers given as a text', { allowHeaders: 'content-type' }],
  ['headers given as null', { allowHeaders: null }],
];

for (const [what, change] of NO_CONTENT_TYPE) {
  test(`[lpw-16.5] a preflight that allows the page and ${what} fails for content-type`, () => {
    const lines = ingestReachFailures([preflight(change)]);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    for (const part of ['OPTIONS', DESKTOP_ORIGIN, 'content-type']) {
      assert.ok(lines[0].includes(part), `'${part}' is not named: ${lines[0]}`);
    }
  });
}

for (const allowHeaders of [
  ['content-type'],
  ['Content-Type'],
  ['authorization, CONTENT-TYPE'],
  ['x-a', 'content-type'],
  ['*'],
]) {
  test(`[lpw-16.5] a preflight that allows the headers ${JSON.stringify(allowHeaders)} passes`, () => {
    assert.deepEqual(ingestReachFailures([preflight({ allowHeaders })]), []);
  });
}

test('[lpw-16.5] a preflight answered 403 without content-type gets its status line alone', () => {
  const lines = ingestReachFailures([preflight({ status: 403, allowHeaders: [] })]);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.ok(lines[0].includes('403'), lines[0]);
});

for (const [what, allowOrigin] of [
  ['an empty allowOrigin', []],
  ['no allowOrigin', undefined],
]) {
  test(`[lpw-16.5] a preflight with ${what} is not judged for headers`, () => {
    for (const [, headers] of [...NO_CONTENT_TYPE, ['', { allowHeaders: ['content-type'] }]]) {
      const { allowOrigin: _allowed, ...answer } = preflight(headers);
      const answers = [allowOrigin === undefined ? answer : { ...answer, allowOrigin }];
      assert.deepEqual(ingestReachFailures(answers), [], JSON.stringify(headers));
    }
  });
}

test('[lpw-16.5] an export answered without allowed headers reaches', () => {
  const answer = preflight({ method: 'POST', ...RIGHT_REACH.POST });
  assert.deepEqual(ingestReachFailures([answer]), []);
});

test('[lpw-16.5] the stand-in upstream allows https://upstream.invalid', () => {
  assert.equal(UPSTREAM_ORIGIN, 'https://upstream.invalid');
});

for (const configured of [CONFIGURED, 'https://localhost:5173']) {
  test(`[lpw-16.5] the origin the upstream allows is not asked about for ${configured}`, () => {
    const asked = ingestOriginProbes(configured).map(({ origin }) => origin);
    assert.ok(!asked.includes(UPSTREAM_ORIGIN));
  });
}

/** Every answer of an ingest that is right in all the check judges. */
const rightRun = (configured) =>
  answersOf(configured, (origin, method) => ({
    upstream: false,
    ...correctIngest(configured)(origin, method),
    ...RIGHT_REACH[method],
  }));

/** The control as it must be: the upstream's own allowance is on every answer. */
const leakingRun = (configured) =>
  rightRun(configured).map((answer) => ({
    ...answer,
    allowOrigin: [...answer.allowOrigin, UPSTREAM_ORIGIN],
  }));

/** A right run but for `change` on the preflight from `origin`. */
const preflightRun = (configured, origin, change) =>
  rightRun(configured).map((answer) =>
    answer.origin === origin && answer.method === 'OPTIONS' ? { ...answer, ...change } : answer,
  );

/** The check's lines when `real` and `control` make the answers of its runs. */
const checkLines = ({ real = rightRun, control = leakingRun }) =>
  ingestCheckFailures(async (configured, isControl) =>
    isControl ? control(configured) : real(configured),
  );

/** Right for every configured origin but `wrongFor`, whose run `wrong` makes. */
const realBut = (wrongFor, wrong) => (configured) =>
  configured === wrongFor ? wrong(configured) : rightRun(configured);

const isControlLine = (line) => line.startsWith('control:');

test('[lpw-16.5] the check asks each configured origin in order, then the control', async () => {
  const calls = [];
  await ingestCheckFailures(async (configured, control) => {
    calls.push([configured, control]);
    return control ? leakingRun(configured) : rightRun(configured);
  });
  assert.deepEqual(calls, [
    ...INGEST_CHECK_ORIGINS.map((configured) => [configured, false]),
    [INGEST_CHECK_ORIGINS[0], true],
  ]);
});

test('[lpw-16.5] the check passes right runs and a control that leaks', async () => {
  assert.deepEqual(await checkLines({}), []);
});

/** Each control in which the upstream's allowance is not seen. */
const NOT_LEAKING = [
  ['is right', rightRun],
  ['is wrong only for its Vary', (c) => rightRun(c).map((answer) => ({ ...answer, vary: [] }))],
  [
    'is wrong only for preflights answered 403',
    (c) =>
      rightRun(c).map((answer) =>
        answer.method === 'OPTIONS' ? { ...answer, status: 403 } : answer,
      ),
  ],
];

for (const [what, control] of NOT_LEAKING) {
  test(`[lpw-16.5] a control that ${what} fails the check with one line`, async () => {
    const lines = await checkLines({ control });
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.ok(isControlLine(lines[0]), lines[0]);
  });
}

for (const configured of new Set([INGEST_CHECK_ORIGINS[0], INGEST_CHECK_ORIGINS.at(-1)])) {
  const prefix = `configured ${configured}: `;

  test(`[lpw-16.5] one preflight answered 403 with ${configured} configured fails the check`, async () => {
    const real = realBut(configured, (c) => preflightRun(c, DESKTOP_ORIGIN, { status: 403 }));
    const lines = await checkLines({ real });
    assert.ok(
      lines.some((line) => line.includes('OPTIONS')),
      `no line names OPTIONS: ${JSON.stringify(lines)}`,
    );
    for (const line of lines) assert.ok(line.startsWith(prefix), line);
  });

  test(`[lpw-16.5] a hostile origin allowed with ${configured} configured fails the check`, async () => {
    const hostile = 'mr://app.evil';
    const real = realBut(configured, (c) => preflightRun(c, hostile, { allowOrigin: [hostile] }));
    const lines = await checkLines({ real });
    assert.ok(
      lines.some((line) => line.startsWith(prefix) && line.includes(hostile)),
      `no line names ${hostile}: ${JSON.stringify(lines)}`,
    );
  });

  test(`[lpw-16.5] a preflight without content-type with ${configured} configured fails the check`, async () => {
    const real = realBut(configured, (c) => preflightRun(c, DESKTOP_ORIGIN, { allowHeaders: [] }));
    const lines = await checkLines({ real });
    assert.ok(
      lines.some((line) => line.startsWith(prefix) && line.includes('content-type')),
      `no line names content-type: ${JSON.stringify(lines)}`,
    );
  });
}

test('[lpw-16.5] the check reports every line of both judgements of every real run', async () => {
  const real = (configured) =>
    rightRun(configured).map((answer) => ({ ...answer, vary: [], status: 500 }));
  const expected = INGEST_CHECK_ORIGINS.flatMap((configured) =>
    [
      ...ingestOriginFailures(configured, real(configured)),
      ...ingestReachFailures(real(configured)),
    ].map((line) => `configured ${configured}: ${line}`),
  );
  assert.deepEqual((await checkLines({ real })).sort(), expected.sort());
});

test('[lpw-16.5] a wrong real run and a control that does not leak are both reported', async () => {
  const real = realBut(INGEST_CHECK_ORIGINS[0], (c) =>
    preflightRun(c, DESKTOP_ORIGIN, { status: 403 }),
  );
  const lines = await checkLines({ real, control: rightRun });
  const others = lines.filter((line) => !isControlLine(line));
  assert.equal(lines.length - others.length, 1, JSON.stringify(lines));
  assert.ok(others.length > 0, 'the real run is not reported');
  for (const line of others) {
    assert.ok(line.startsWith(`configured ${INGEST_CHECK_ORIGINS[0]}: `), line);
  }
});

test("[lpw-16.5] the leaking control's own lines are not reported beside a wrong real run", async () => {
  const real = (configured) => preflightRun(configured, DESKTOP_ORIGIN, { status: 403 });
  const lines = await checkLines({ real });
  assert.ok(lines.length > 0, 'the real runs are not reported');
  for (const line of lines) assert.ok(!line.includes(UPSTREAM_ORIGIN), line);
});

for (const [what, failsOn] of [
  ['first', (calls) => calls === 1],
  ['control', (_calls, control) => control],
]) {
  test(`[lpw-16.5] the check rejects with the error its ${what} run rejects with`, async () => {
    const error = new Error('the ingest did not start');
    let calls = 0;
    const checked = ingestCheckFailures(async (configured, control) => {
      calls += 1;
      if (failsOn(calls, control)) throw error;
      return rightRun(configured);
    });
    await assert.rejects(checked, (thrown) => thrown === error);
  });
}
