// The door of a world opened to friends: the kept password record, who the door admits and what it
// refuses, the ticket relay, and what a joiner's knock makes of the answers.
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isTokenShaped as isTokenShapedInPage } from '../../../client/src/net/worldDoor';
import type { AccessRule } from '../../launcher/src/bridge';
import { WorldRefusal } from './host';
import { HOST_ISSUER, TOKEN_MAX_BYTES } from './hostGate';
import { isTokenShaped } from './publish';
import { PIN_REFUSED } from './tlsPin';
import {
  ATTEMPTS_ALL_MAX,
  ATTEMPTS_MAX,
  ATTEMPTS_WINDOW_MS,
  createDoor,
  type DoorOwner,
  type DoorPost,
  HASHING_MAX,
  type HashPassword,
  keepPassword,
  keptPassword,
  knock,
  OWNER_CALLS_MAX,
  PASSWORD_MAX_CHARS,
  PASSWORD_MIN_CHARS,
  type PasswordRecord,
  passwordRefusal,
} from './worldDoor';
import { nodeTokenDeps, type TokenDeps } from './worlds';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// --- nothing the door is told is logged, in any case of this file --------------------------------

const TICKET_START = 'relay-me-';
const HANDLE = 'friend_handle_77';
/** A ticket: 43 base64url characters. */
const ticketNo = (n: number): string => `${TICKET_START}${n}`.padEnd(43, '-');
const TICKET = ticketNo(0);

const CONSOLE = ['error', 'warn', 'log', 'info'] as const;
let logged: unknown[][] = [];

function expectNothingLogged(): void {
  const text = inspect(logged, { depth: 10 });
  expect(text).not.toContain(TICKET_START);
  expect(text).not.toContain(HANDLE);
}

beforeEach(() => {
  logged = [];
  for (const method of CONSOLE) {
    const spy = vi.spyOn(console, method).mockImplementation((...said: unknown[]) => {
      logged.push(said);
    });
    cleanups.push(() => spy.mockRestore());
  }
});

afterEach(expectNothingLogged);

// --- the fakes -------------------------------------------------------------------------------------

const KEYS = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const OTHER_KEYS = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = KEYS.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const json = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A token for `identity` signed as a host signs its own. */
function tokenFor(identity: string, key: KeyObject = KEYS.privateKey): string {
  const claims = { hex_identity: identity, sub: 'a-subject', iss: HOST_ISSUER, iat: 1_800_000_000 };
  const text = `${json({ alg: 'ES256', typ: 'JWT' })}.${json(claims)}`;
  const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' });
  return `${text}.${signature.toString('base64url')}`;
}

const identityNo = (n: number): string => n.toString(16).padStart(64, 'c');
const JOINER = identityNo(1);
const JOINER_TOKEN = tokenFor(JOINER);
/** The identity the owner makes for a caller that has none. */
const MINTED = identityNo(2);
const MINTED_TOKEN = tokenFor(MINTED);

const RIGHT = 'seven lamps by the harbour';
const WRONG = 'seven lamps by the harbor';
const SALT = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

const digest = (password: string, salt: Uint8Array): Uint8Array =>
  createHash('sha256').update(salt).update(password).digest();
const RECORD: PasswordRecord = { salt: SALT, hash: digest(RIGHT, SALT) };

const HOME = '192.168.1.10';
const addressNo = (n: number): string => `10.0.0.${n}`;

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve() };
}

/** Everything that can run without a promise a test holds has run. */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

interface From {
  readonly address?: string;
  readonly token?: string;
  /** The whole header value, in the place of `Bearer <token>`. */
  readonly authorization?: string;
}

interface World {
  rule: AccessRule;
  open: boolean;
  now: number;
  record: () => PasswordRecord | undefined;
}

function setUp(start: Partial<World> = {}) {
  const world: World = {
    rule: 'password',
    open: true,
    now: 5_000_000,
    record: () => RECORD,
    ...start,
  };
  /** The identities the world admits already. */
  const members = new Set<string>();
  let held: Promise<void> = Promise.resolve();
  const hash = vi.fn<HashPassword>(async (password, salt) => {
    await held;
    return digest(password, salt);
  });
  const admitted = vi.fn<DoorOwner['admitted']>(async (identity) => members.has(identity));
  const admit = vi.fn<DoorOwner['admit']>(async (identity) =>
    identity === undefined ? { identity: MINTED, token: MINTED_TOKEN } : { identity },
  );
  const checkAccount = vi.fn<DoorOwner['checkAccount']>(async (identity) =>
    identity === undefined ? { checked: true, token: MINTED_TOKEN } : { checked: true },
  );
  const door = createDoor({
    rule: () => world.rule,
    open: () => world.open,
    publicKeyPem: PEM,
    password: () => world.record(),
    hash,
    nowMs: () => world.now,
    owner: { admitted, admit, checkAccount },
  });
  const sendText = async (body: string, from: From = {}): Promise<Answer> => {
    const { address = HOME, token } = from;
    const authorization =
      from.authorization ?? (token === undefined ? undefined : `Bearer ${token}`);
    const answer = await door.answer({ address, authorization, body });
    return { status: answer.status, body: JSON.parse(answer.body) as unknown };
  };
  const send = (body: unknown, from?: From): Promise<Answer> =>
    sendText(JSON.stringify(body), from);
  return {
    world,
    members,
    door,
    hash,
    admitted,
    admit,
    checkAccount,
    send,
    sendText,
    /** Every hash started from now on waits until the function returned is called. */
    holdHashes: (): (() => void) => {
      const gate = deferred();
      held = gate.promise;
      return () => {
        held = Promise.resolve();
        gate.resolve();
      };
    },
    /** Send `count` wrong passwords, one after the other. */
    wrongTimes: async (count: number, from?: From): Promise<void> => {
      for (let i = 0; i < count; i += 1) {
        expect(await send({ password: WRONG }, from)).toEqual(WRONG_PASSWORD);
      }
    },
    expectNoOwnerCall: (): void => {
      expect(admitted).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
      expect(checkAccount).not.toHaveBeenCalled();
    },
  };
}

const refusedWith = (status: number, error: string): Answer => ({ status, body: { error } });
const ADMITTED: Answer = { status: 200, body: { rule: 'password', admitted: true } };
const ADMITTED_NEW: Answer = {
  status: 200,
  body: { rule: 'password', admitted: true, token: MINTED_TOKEN },
};
const REQUIRED: Answer = {
  status: 401,
  body: { rule: 'password', admitted: false, error: 'password-required' },
};
const WRONG_PASSWORD = refusedWith(403, 'wrong-password');
const LOCKED = refusedWith(429, 'too-many-attempts');
const BUSY = refusedWith(503, 'busy');
const CLOSED = refusedWith(503, 'closed');
const BAD_REQUEST = refusedWith(400, 'bad-request');
const BAD_TOKEN = refusedWith(401, 'bad-token');

// --- the password door -------------------------------------------------------------------------------

describe('the door, a password', () => {
  it('[lpw-14.6] admits a caller with no token as a new identity and gives it its token', async () => {
    const { send, admit, hash } = setUp();
    expect(await send({ password: RIGHT })).toEqual(ADMITTED_NEW);
    expect(admit.mock.calls).toEqual([[undefined]]);
    expect(hash.mock.calls).toEqual([[RIGHT, RECORD.salt]]);
  });

  it("[lpw-14.6] admits exactly the caller's identity and sends no token back", async () => {
    const { send, admit } = setUp();
    expect(await send({ password: RIGHT }, { token: JOINER_TOKEN })).toEqual(ADMITTED);
    expect(admit.mock.calls).toEqual([[JOINER]]);
  });

  it('[lpw-14.6] calls the owner for nothing when the password is wrong', async () => {
    const { send, expectNoOwnerCall } = setUp();
    expect(await send({ password: WRONG })).toEqual(WRONG_PASSWORD);
    expectNoOwnerCall();
  });

  it('[lpw-14.6] admits no identity whose password is wrong', async () => {
    const { send, admit } = setUp();
    expect(await send({ password: WRONG }, { token: JOINER_TOKEN })).toEqual(WRONG_PASSWORD);
    expect(admit).not.toHaveBeenCalled();
  });

  it.each<{ label: string; record: World['record'] }>([
    { label: 'no record is kept', record: () => undefined },
    {
      label: 'the record cannot be read',
      record: () => {
        throw new WorldRefusal('the record cannot be used (test)');
      },
    },
    {
      label: 'the record holds a hash of another length',
      record: () => ({ salt: SALT, hash: RECORD.hash.slice(0, 31) }),
    },
  ])('[lpw-14.6] takes no password as right when $label', async ({ record }) => {
    const { send, admit } = setUp({ record });
    expect(await send({ password: RIGHT })).toEqual(WRONG_PASSWORD);
    expect(admit).not.toHaveBeenCalled();
  });

  it('[lpw-14.6] takes no password as right when it cannot be hashed', async () => {
    const { send, hash, admit } = setUp();
    hash.mockRejectedValueOnce(new Error('the hasher stopped (test)'));
    expect(await send({ password: RIGHT })).toEqual(WRONG_PASSWORD);
    expect(admit).not.toHaveBeenCalled();
  });

  it('[lpw-14.6] asks for a password when none is sent', async () => {
    const { send, hash, admit } = setUp();
    expect(await send({})).toEqual(REQUIRED);
    expect(await send({}, { token: JOINER_TOKEN })).toEqual(REQUIRED);
    expect(hash).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });

  it('[lpw-14.6] lets anyone in under the rule open and hashes no password', async () => {
    const { send, hash, admit } = setUp({ rule: 'open' });
    const open: Answer = { status: 200, body: { rule: 'open', admitted: true } };
    expect(await send({})).toEqual(open);
    expect(await send({ password: WRONG })).toEqual(open);
    expect(hash).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });

  it('[lpw-14.6] says the world is unavailable when the owner cannot admit', async () => {
    const { send, admit } = setUp();
    admit.mockRejectedValueOnce(new Error('no answer (test)'));
    expect(await send({ password: RIGHT })).toEqual(refusedWith(503, 'unavailable'));
  });
});

describe('the door, how many passwords it checks', () => {
  it('[lpw-14.6] refuses the sixth from one source unhashed, the right one included', async () => {
    const { send, hash, wrongTimes, expectNoOwnerCall } = setUp();
    expect(ATTEMPTS_MAX).toBe(5);
    await wrongTimes(ATTEMPTS_MAX);
    expect(await send({ password: RIGHT })).toEqual(LOCKED);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_MAX);
    expectNoOwnerCall();
  });

  it('[lpw-14.6] refuses the sixth for one identity from six addresses', async () => {
    const { send, hash, admit, wrongTimes } = setUp();
    for (let i = 1; i <= ATTEMPTS_MAX; i += 1) {
      await wrongTimes(1, { address: addressNo(i), token: JOINER_TOKEN });
    }
    expect(await send({ password: RIGHT }, { address: HOME, token: JOINER_TOKEN })).toEqual(LOCKED);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_MAX);
    expect(admit).not.toHaveBeenCalled();
  });

  it('[lpw-14.6] takes one more once the first is ten minutes old, and only one', async () => {
    const { send, world, hash, wrongTimes } = setUp();
    expect(ATTEMPTS_WINDOW_MS).toBe(600_000);
    const first = world.now;
    await wrongTimes(1);
    world.now = first + 1_000;
    await wrongTimes(ATTEMPTS_MAX - 1);
    world.now = first + ATTEMPTS_WINDOW_MS - 1;
    expect(await send({ password: WRONG })).toEqual(LOCKED);
    world.now = first + ATTEMPTS_WINDOW_MS + 1;
    await wrongTimes(1);
    expect(await send({ password: WRONG })).toEqual(LOCKED);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_MAX + 1);
  });

  it('[lpw-14.6] no longer counts an attempt exactly ten minutes old', async () => {
    const { send, world, hash, wrongTimes } = setUp();
    const first = world.now;
    await wrongTimes(ATTEMPTS_MAX);
    world.now = first + 599_999;
    expect(await send({ password: WRONG })).toEqual(LOCKED);
    world.now = first + 600_000;
    await wrongTimes(1);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_MAX + 1);
  });

  it('[lpw-14.6] refuses a new source once all sources together used their thirty', async () => {
    const { send, hash, admit, members, wrongTimes } = setUp();
    expect(ATTEMPTS_ALL_MAX).toBe(30);
    for (let i = 1; i <= ATTEMPTS_ALL_MAX; i += 1) await wrongTimes(1, { address: addressNo(i) });
    expect(await send({ password: RIGHT }, { address: HOME })).toEqual(LOCKED);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_ALL_MAX);
    expect(admit).not.toHaveBeenCalled();
    // One the world admitted already needs no check.
    members.add(JOINER);
    expect(await send({}, { address: HOME, token: JOINER_TOKEN })).toEqual(ADMITTED);
  });

  it('[lpw-14.6] counts an IPv4 address and its IPv6-mapped form as one source', async () => {
    const { send, hash, wrongTimes } = setUp();
    await wrongTimes(2, { address: '1.2.3.4' });
    await wrongTimes(2, { address: '::ffff:1.2.3.4' });
    await wrongTimes(1, { address: '::FFFF:1.2.3.4' });
    expect(await send({ password: RIGHT }, { address: '1.2.3.4' })).toEqual(LOCKED);
    expect(await send({ password: RIGHT }, { address: '::ffff:1.2.3.4' })).toEqual(LOCKED);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_MAX);
  });

  it('[lpw-14.6] lets another identity in from another source while one is refused', async () => {
    const { send, admit, wrongTimes } = setUp();
    const other = identityNo(9);
    await wrongTimes(ATTEMPTS_MAX, { token: JOINER_TOKEN });
    expect(await send({ password: RIGHT }, { token: JOINER_TOKEN })).toEqual(LOCKED);
    const elsewhere = { address: addressNo(1), token: tokenFor(other) };
    expect(await send({ password: RIGHT }, elsewhere)).toEqual(ADMITTED);
    expect(admit.mock.calls).toEqual([[other]]);
  });

  it('[lpw-14.6] hashes only one of two that race for the last check', async () => {
    const { send, hash, admit, holdHashes, wrongTimes } = setUp();
    await wrongTimes(ATTEMPTS_MAX - 1);
    const release = holdHashes();
    const first = send({ password: RIGHT });
    const second = send({ password: RIGHT });
    expect(await second).toEqual(LOCKED);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_MAX);
    release();
    expect(await first).toEqual(ADMITTED_NEW);
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('[lpw-14.6] counts right passwords too, so one source makes five identities', async () => {
    const { send, admit } = setUp();
    for (let i = 0; i < ATTEMPTS_MAX; i += 1) {
      expect(await send({ password: RIGHT })).toEqual(ADMITTED_NEW);
    }
    expect(await send({ password: RIGHT })).toEqual(LOCKED);
    expect(admit).toHaveBeenCalledTimes(ATTEMPTS_MAX);
  });

  it('[lpw-14.6] is busy while its hashes are in flight, and does not count that', async () => {
    const { send, hash, holdHashes, wrongTimes } = setUp();
    await wrongTimes(ATTEMPTS_MAX - 1);
    const release = holdHashes();
    const others = Array.from({ length: HASHING_MAX }, (_, i) =>
      send({ password: WRONG }, { address: addressNo(i + 1) }),
    );
    await settle();
    expect(await send({ password: RIGHT })).toEqual(BUSY);
    expect(hash).toHaveBeenCalledTimes(ATTEMPTS_MAX - 1 + HASHING_MAX);
    release();
    expect(await Promise.all(others)).toEqual(others.map(() => WRONG_PASSWORD));
    // Its last check: had the busy one counted, this would be refused.
    expect(await send({ password: RIGHT })).toEqual(ADMITTED_NEW);
  });
});

describe('the door, an identity the world admitted', () => {
  it('[lpw-14.6] enters whatever password it sends, unhashed', async () => {
    const { send, members, hash, admit } = setUp();
    members.add(JOINER);
    expect(await send({ password: WRONG }, { token: JOINER_TOKEN })).toEqual(ADMITTED);
    expect(hash).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'yes', member: true, answer: ADMITTED },
    { label: 'no', member: false, answer: REQUIRED },
  ])("[lpw-14.6] asks the owner about it once: the answer '$label' is remembered", async ({
    member,
    answer,
  }) => {
    const { send, members, admitted } = setUp();
    if (member) members.add(JOINER);
    expect(await send({}, { token: JOINER_TOKEN })).toEqual(answer);
    expect(await send({}, { token: JOINER_TOKEN })).toEqual(answer);
    expect(admitted.mock.calls).toEqual([[JOINER]]);
  });

  it('[lpw-14.6] enters again after this door admitted it, with no owner call', async () => {
    const { send, admitted, admit } = setUp();
    expect(await send({ password: RIGHT }, { token: JOINER_TOKEN })).toEqual(ADMITTED);
    expect(admitted).toHaveBeenCalledTimes(1);
    expect(await send({}, { token: JOINER_TOKEN })).toEqual(ADMITTED);
    expect(admitted).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('[lpw-14.6] enters again with the token the door gave it, with no owner call', async () => {
    const { send, admitted, admit } = setUp();
    expect(await send({ password: RIGHT })).toEqual(ADMITTED_NEW);
    expect(await send({}, { token: MINTED_TOKEN })).toEqual(ADMITTED);
    expect(admitted).not.toHaveBeenCalled();
    expect(admit).toHaveBeenCalledTimes(1);
  });
});

describe('the door, while it cannot answer', () => {
  it('[lpw-14.6] is closed when the world is not open to friends, and calls nothing', async () => {
    const { send, hash, expectNoOwnerCall } = setUp({ open: false });
    expect(await send({ password: RIGHT })).toEqual(CLOSED);
    expect(await send({}, { token: JOINER_TOKEN })).toEqual(CLOSED);
    expect(await send({ ticket: TICKET }, { token: JOINER_TOKEN })).toEqual(CLOSED);
    expect(hash).not.toHaveBeenCalled();
    expectNoOwnerCall();
  });

  it('[lpw-14.6] admits nobody when the world closed during the hash', async () => {
    const { send, world, hash, admit, holdHashes } = setUp();
    const release = holdHashes();
    const answer = send({ password: RIGHT });
    await settle();
    expect(hash).toHaveBeenCalledTimes(1);
    world.open = false;
    release();
    expect(await answer).toEqual(CLOSED);
    expect(admit).not.toHaveBeenCalled();
  });

  it('[lpw-14.6] makes no owner call over the limit, and makes it later', async () => {
    const { send, admitted } = setUp();
    const gate = deferred();
    admitted.mockImplementation(async () => {
      await gate.promise;
      return false;
    });
    const waiting = Array.from({ length: OWNER_CALLS_MAX }, (_, i) =>
      send({}, { token: tokenFor(identityNo(20 + i)) }),
    );
    await settle();
    expect(admitted).toHaveBeenCalledTimes(OWNER_CALLS_MAX);
    expect(await send({}, { token: JOINER_TOKEN })).toEqual(BUSY);
    expect(admitted).toHaveBeenCalledTimes(OWNER_CALLS_MAX);
    gate.resolve();
    expect(await Promise.all(waiting)).toEqual(waiting.map(() => REQUIRED));
    expect(await send({}, { token: JOINER_TOKEN })).toEqual(REQUIRED);
  });
});

describe('the door, a request it cannot read', () => {
  const E_ACUTE = String.fromCharCode(0x00e9);

  it.each([
    { label: 'nothing', body: '' },
    { label: 'text that is not JSON', body: 'password' },
    { label: 'an array', body: '[]' },
    { label: 'null', body: 'null' },
    { label: 'a string', body: '"password"' },
    { label: 'another key', body: JSON.stringify({ password: RIGHT, name: 'x' }) },
    { label: 'both keys', body: JSON.stringify({ password: RIGHT, ticket: TICKET }) },
    { label: 'a password that is a number', body: '{"password":12345678}' },
    { label: 'a password that is a list', body: JSON.stringify({ password: [RIGHT] }) },
    { label: 'a ticket that is null', body: '{"ticket":null}' },
    { label: 'a password of 1025 bytes', body: JSON.stringify({ password: 'a'.repeat(1025) }) },
    {
      label: 'a password of 513 characters and 1026 bytes',
      body: JSON.stringify({ password: E_ACUTE.repeat(513) }),
    },
  ])('[lpw-14.6] refuses $label', async ({ body }) => {
    const { sendText, hash, expectNoOwnerCall } = setUp();
    expect(await sendText(body)).toEqual(BAD_REQUEST);
    expect(hash).not.toHaveBeenCalled();
    expectNoOwnerCall();
  });

  it('[lpw-14.6] reads a password of 1024 bytes', async () => {
    const { send, hash } = setUp();
    expect(await send({ password: 'a'.repeat(1024) })).toEqual(WRONG_PASSWORD);
    expect(hash).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'another scheme', authorization: `Basic ${JOINER_TOKEN}` },
    { label: 'no scheme', authorization: JOINER_TOKEN },
    { label: 'no token', authorization: 'Bearer ' },
    { label: 'an empty text', authorization: '' },
    {
      label: 'a token another key signed',
      authorization: `Bearer ${tokenFor(JOINER, OTHER_KEYS.privateKey)}`,
    },
    { label: 'text behind the token', authorization: `Bearer ${JOINER_TOKEN} x` },
  ])('[lpw-14.6] refuses an authorization of $label', async ({ authorization }) => {
    const { send, hash, expectNoOwnerCall } = setUp();
    expect(await send({ password: RIGHT }, { authorization })).toEqual(BAD_TOKEN);
    expect(hash).not.toHaveBeenCalled();
    expectNoOwnerCall();
  });
});

// --- the ticket relay --------------------------------------------------------------------------------

describe('the door, a ticket', () => {
  it.each([
    true,
    false,
  ])('[lpw-14.7] is relayed once for its caller: checked %s', async (checked) => {
    const { send, checkAccount, admit } = setUp();
    checkAccount.mockResolvedValueOnce({ checked });
    expect(await send({ ticket: TICKET }, { token: JOINER_TOKEN })).toEqual({
      status: 200,
      body: { checked },
    });
    expect(checkAccount.mock.calls).toEqual([[JOINER, TICKET]]);
    expect(admit).not.toHaveBeenCalled();
  });

  it('[lpw-14.7] of a caller with no token is relayed for a new identity', async () => {
    const { send, checkAccount } = setUp();
    expect(await send({ ticket: TICKET })).toEqual({
      status: 200,
      body: { checked: true, token: MINTED_TOKEN },
    });
    expect(checkAccount.mock.calls).toEqual([[undefined, TICKET]]);
  });

  it('[lpw-14.7] is not relayed again', async () => {
    const { send, checkAccount } = setUp();
    expect((await send({ ticket: TICKET })).status).toBe(200);
    const again = { address: addressNo(1), token: JOINER_TOKEN };
    expect(await send({ ticket: TICKET }, again)).toEqual(refusedWith(403, 'ticket-used'));
    expect(checkAccount).toHaveBeenCalledTimes(1);
  });

  it.each<{ label: string; from: From }>([
    { label: 'a caller with no token', from: {} },
    { label: 'a caller the owner is asked about first', from: { token: JOINER_TOKEN } },
  ])('[lpw-14.7] sent twice at once by $label is relayed once', async ({ from }) => {
    const { send, checkAccount } = setUp();
    const gate = deferred();
    checkAccount.mockImplementation(async () => {
      await gate.promise;
      return { checked: true };
    });
    const first = send({ ticket: TICKET }, from);
    const second = send({ ticket: TICKET }, from);
    expect(await second).toEqual(refusedWith(403, 'ticket-used'));
    gate.resolve();
    expect(await first).toEqual({ status: 200, body: { checked: true } });
    expect(checkAccount).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'no characters', ticket: '' },
    { label: '42 characters', ticket: TICKET.slice(1) },
    { label: '44 characters', ticket: `${TICKET}-` },
    { label: 'a character outside base64url', ticket: `${TICKET.slice(1)}+` },
    { label: 'a line break after it', ticket: `${TICKET}\n` },
  ])('[lpw-14.7] with $label is refused and not relayed', async ({ ticket }) => {
    const { send, expectNoOwnerCall } = setUp();
    expect(await send({ ticket }, { token: JOINER_TOKEN })).toEqual(BAD_REQUEST);
    expectNoOwnerCall();
  });

  it('[lpw-14.7] the world refuses: nothing of it or of the refusal is answered or logged', async () => {
    const { door, checkAccount } = setUp();
    checkAccount.mockRejectedValueOnce(new Error(`${TICKET} belongs to ${HANDLE}`));
    const answer = await door.answer({
      address: HOME,
      authorization: `Bearer ${JOINER_TOKEN}`,
      body: JSON.stringify({ ticket: TICKET }),
    });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toEqual({ error: 'check-refused' });
    expect(answer.body).not.toContain(TICKET);
    expect(answer.body).not.toContain(HANDLE);
    expectNothingLogged();
  });

  it('[lpw-14.7] of an identity the world admitted is not relayed', async () => {
    const { send, members, checkAccount } = setUp();
    members.add(JOINER);
    const answer = await send({ ticket: TICKET }, { token: JOINER_TOKEN });
    expect(answer).toEqual(refusedWith(403, 'already-admitted'));
    expect(checkAccount).not.toHaveBeenCalled();
  });

  it('[lpw-14.7] is not relayed under the rule open', async () => {
    const { send, checkAccount } = setUp({ rule: 'open' });
    const answer = await send({ ticket: TICKET }, { token: JOINER_TOKEN });
    expect(answer).toEqual(refusedWith(403, 'already-admitted'));
    expect(checkAccount).not.toHaveBeenCalled();
  });

  it.each<{ label: string; from: (n: number) => From }>([
    { label: 'one source', from: () => ({}) },
    {
      label: 'one identity at many addresses',
      from: (n) => ({ address: addressNo(n), token: JOINER_TOKEN }),
    },
  ])('[lpw-14.7] the sixth from $label is not relayed', async ({ from }) => {
    const { send, checkAccount } = setUp();
    for (let i = 1; i <= ATTEMPTS_MAX; i += 1) {
      expect((await send({ ticket: ticketNo(i) }, from(i))).status).toBe(200);
    }
    const sixth = ATTEMPTS_MAX + 1;
    expect(await send({ ticket: ticketNo(sixth) }, from(sixth))).toEqual(LOCKED);
    expect(checkAccount).toHaveBeenCalledTimes(ATTEMPTS_MAX);
  });

  it.each<{ label: string; from: (n: number) => From }>([
    { label: 'source', from: () => ({}) },
    { label: 'identity', from: (n) => ({ address: addressNo(n), token: JOINER_TOKEN }) },
  ])('[lpw-14.7] sent again after its relay is counted for its $label', async ({ from }) => {
    const { send, checkAccount } = setUp();
    expect((await send({ ticket: TICKET }, from(1))).status).toBe(200);
    for (let i = 2; i <= ATTEMPTS_MAX; i += 1) {
      expect(await send({ ticket: TICKET }, from(i))).toEqual(refusedWith(403, 'ticket-used'));
    }
    const next = ATTEMPTS_MAX + 1;
    expect(await send({ ticket: ticketNo(next) }, from(next))).toEqual(LOCKED);
    expect(checkAccount).toHaveBeenCalledTimes(1);
  });

  it('[lpw-14.7] leaves the password checks of its source alone', async () => {
    const { send } = setUp();
    for (let i = 1; i <= ATTEMPTS_MAX + 1; i += 1) await send({ ticket: ticketNo(i) });
    expect(await send({ password: RIGHT })).toEqual(ADMITTED_NEW);
  });
});

describe('the door, a ticket it could not relay', () => {
  type Rig = ReturnType<typeof setUp>;

  /** `TICKET` sent again is relayed now, and then not once more. */
  async function expectRelayedOnce({ send, checkAccount }: Rig, from: From): Promise<void> {
    expect(checkAccount).not.toHaveBeenCalled();
    expect((await send({ ticket: TICKET }, from)).status).toBe(200);
    expect(await send({ ticket: TICKET }, from)).toEqual(refusedWith(403, 'ticket-used'));
    expect(checkAccount).toHaveBeenCalledTimes(1);
  }

  it.each<{ label: string; from: From }>([
    { label: 'a caller with no token', from: {} },
    { label: 'a caller the owner is asked about first', from: { token: JOINER_TOKEN } },
  ])('[lpw-14.7] while it was busy is relayed later: $label', async ({ from }) => {
    const r = setUp();
    const gate = deferred();
    r.admitted.mockImplementation(async () => {
      await gate.promise;
      return false;
    });
    const others = Array.from({ length: OWNER_CALLS_MAX }, (_, i) =>
      r.send({}, { token: tokenFor(identityNo(20 + i)) }),
    );
    await settle();
    expect(await r.send({ ticket: TICKET }, from)).toEqual(BUSY);
    gate.resolve();
    await Promise.all(others);
    await expectRelayedOnce(r, from);
  });

  it('[lpw-14.7] because the world closed is relayed once it is open again', async () => {
    const r = setUp();
    const gate = deferred();
    r.admitted.mockImplementationOnce(async () => {
      await gate.promise;
      return false;
    });
    const from = { token: JOINER_TOKEN };
    const answer = r.send({ ticket: TICKET }, from);
    await settle();
    r.world.open = false;
    gate.resolve();
    expect(await answer).toEqual(CLOSED);
    r.world.open = true;
    await expectRelayedOnce(r, from);
  });

  it('[lpw-14.7] because its caller could not be looked up is relayed later', async () => {
    const r = setUp();
    r.admitted.mockRejectedValueOnce(new Error('no answer (test)'));
    const from = { token: JOINER_TOKEN };
    expect(await r.send({ ticket: TICKET }, from)).toEqual(refusedWith(503, 'unavailable'));
    await expectRelayedOnce(r, from);
  });

  it('[lpw-14.7] is still counted: the sixth time it is refused', async () => {
    const { send, admitted, checkAccount } = setUp();
    admitted.mockRejectedValue(new Error('no answer (test)'));
    const from = { token: JOINER_TOKEN };
    for (let i = 0; i < ATTEMPTS_MAX; i += 1) {
      expect(await send({ ticket: TICKET }, from)).toEqual(refusedWith(503, 'unavailable'));
    }
    expect(await send({ ticket: TICKET }, from)).toEqual(LOCKED);
    expect(checkAccount).not.toHaveBeenCalled();
  });

  it('[lpw-14.7] is not one the world was asked about and refused: that is used up', async () => {
    const { send, checkAccount } = setUp();
    checkAccount.mockRejectedValueOnce(new Error('refused (test)'));
    expect(await send({ ticket: TICKET })).toEqual(refusedWith(403, 'check-refused'));
    expect(await send({ ticket: TICKET })).toEqual(refusedWith(403, 'ticket-used'));
    expect(checkAccount).toHaveBeenCalledTimes(1);
  });
});

// --- the kept password ---------------------------------------------------------------------------------

const POSIX = process.platform !== 'win32';
const TOKENS: TokenDeps = POSIX
  ? {
      platform: process.platform,
      run: () => {
        throw new Error('no command is needed here');
      },
    }
  : nodeTokenDeps();
const FILE = 'door-password';

function worldDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mr-door-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const keep = (dir: string, password: string, salt: Uint8Array = SALT): Promise<void> =>
  keepPassword(dir, password, {
    tokens: TOKENS,
    hash: async (text, given) => digest(text, given),
    salt: () => salt,
  });

const modeOf = (path: string): number => statSync(path).mode & 0o777;

/** What `keptPassword` throws. */
function refusalOf(dir: string): WorldRefusal {
  try {
    keptPassword(dir, TOKENS);
  } catch (error) {
    expect(error).toBeInstanceOf(WorldRefusal);
    return error as WorldRefusal;
  }
  throw new Error('the record was taken');
}

describe('passwordRefusal', () => {
  it.each([PASSWORD_MIN_CHARS, PASSWORD_MAX_CHARS])('[lpw-14.6] takes %i characters', (length) => {
    expect(passwordRefusal('a'.repeat(length))).toBeUndefined();
  });

  it('[lpw-14.6] the limits are 8 and 128 characters', () => {
    expect([PASSWORD_MIN_CHARS, PASSWORD_MAX_CHARS]).toEqual([8, 128]);
  });

  it.each<{ label: string; value: unknown }>([
    { label: 'nothing', value: undefined },
    { label: 'an empty text', value: '' },
    { label: '7 characters', value: 'a'.repeat(7) },
    { label: '129 characters', value: 'a'.repeat(129) },
    { label: 'null', value: null },
    { label: 'a number', value: 123_456_789 },
    { label: 'a list of 8', value: 'abcdefgh'.split('') },
  ])('[lpw-14.6] refuses $label', ({ value }) => {
    expect(passwordRefusal(value)).toEqual(expect.stringMatching(/./));
  });
});

describe('the kept password', () => {
  it('[lpw-14.6] is read back as the salt and the hash', async () => {
    const dir = worldDir();
    await keep(dir, RIGHT);
    const record = keptPassword(dir, TOKENS);
    expect(Buffer.from(record?.salt ?? []).equals(RECORD.salt)).toBe(true);
    expect(Buffer.from(record?.hash ?? []).equals(RECORD.hash)).toBe(true);
  });

  it.skipIf(!POSIX)('[lpw-14.6] is a file for the user alone, also when replaced', async () => {
    const dir = worldDir();
    await keep(dir, RIGHT);
    expect(modeOf(join(dir, FILE))).toBe(0o600);
    await keep(dir, WRONG);
    expect(modeOf(join(dir, FILE))).toBe(0o600);
  });

  it('[lpw-14.6] holds no password', async () => {
    const dir = worldDir();
    await keep(dir, RIGHT);
    expect(readdirSync(dir)).toEqual([FILE]);
    const text = readFileSync(join(dir, FILE), 'latin1');
    for (const encoding of ['utf8', 'hex', 'base64url'] as const) {
      expect(text).not.toContain(Buffer.from(RIGHT).toString(encoding));
    }
  });

  it('[lpw-14.6] is replaced whole: the new one opens the door and the old one does not', async () => {
    const dir = worldDir();
    const renewed = 'nine lamps by the harbour';
    await keep(dir, RIGHT);
    await keep(
      dir,
      renewed,
      SALT.map((byte) => byte + 100),
    );
    expect(readdirSync(dir)).toEqual([FILE]);
    const { send } = setUp({ record: () => keptPassword(dir, TOKENS) });
    expect(await send({ password: RIGHT })).toEqual(WRONG_PASSWORD);
    expect(await send({ password: renewed })).toEqual(ADMITTED_NEW);
  });

  it('[lpw-14.6] is undefined when there is none', () => {
    expect(keptPassword(worldDir(), TOKENS)).toBeUndefined();
  });

  it.skipIf(!POSIX)('[lpw-14.6] is refused, unquoted, when others can read its file', async () => {
    const dir = worldDir();
    await keep(dir, RIGHT);
    chmodSync(join(dir, FILE), 0o644);
    const { message } = refusalOf(dir);
    expect(message).not.toContain(readFileSync(join(dir, FILE), 'utf8').trim());
    for (const bytes of [RECORD.salt, RECORD.hash]) {
      for (const encoding of ['hex', 'base64url'] as const) {
        expect(message).not.toContain(Buffer.from(bytes).toString(encoding));
      }
    }
    chmodSync(join(dir, FILE), 0o600);
    expect(keptPassword(dir, TOKENS)).toBeDefined();
  });

  it.each([
    { label: 'other text', text: 'marmalade' },
    { label: 'an object of something else', text: '{"marmalade":"quince"}' },
    { label: 'a list', text: '["marmalade"]' },
  ])('[lpw-14.6] is refused, unquoted, when its file holds $label', ({ text }) => {
    const dir = worldDir();
    writeFileSync(join(dir, FILE), text, { mode: 0o600 });
    const { message } = refusalOf(dir);
    expect(message).not.toBe('');
    expect(message).not.toMatch(/marmalade|quince/);
  });

  it('[lpw-14.6] is refused when its file is empty or cut short', async () => {
    const dir = worldDir();
    await keep(dir, RIGHT);
    const whole = readFileSync(join(dir, FILE), 'utf8');
    writeFileSync(join(dir, FILE), whole.slice(0, Math.floor(whole.length / 2)));
    refusalOf(dir);
    writeFileSync(join(dir, FILE), '');
    refusalOf(dir);
  });

  it('[lpw-14.6] is not written for a password that cannot be used', async () => {
    const dir = worldDir();
    await expect(keep(dir, 'a'.repeat(PASSWORD_MIN_CHARS - 1))).rejects.toBeInstanceOf(
      WorldRefusal,
    );
    expect(readdirSync(dir)).toEqual([]);
  });
});

// --- the joiner's knock --------------------------------------------------------------------------------

/** A post that gives `answers` in turn: an Error rejects. */
function postOf(...answers: ({ status: number; body: string } | Error)[]) {
  let next = 0;
  return vi.fn<DoorPost>(async () => {
    const answer = answers[next];
    next += 1;
    if (answer === undefined) throw new Error('one request too many (test)');
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

const said = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });

describe('knock', () => {
  it('[lpw-14.10] enters with the token it was given when it sent none', async () => {
    const post = postOf(said(200, { rule: 'password', admitted: true, token: MINTED_TOKEN }));
    expect(await knock(post, { password: RIGHT })).toEqual({ kind: 'enter', token: MINTED_TOKEN });
  });

  it('[lpw-14.10] enters and takes no other token when it sent one', async () => {
    const post = postOf(said(200, { rule: 'password', admitted: true, token: MINTED_TOKEN }));
    expect(await knock(post, { token: JOINER_TOKEN })).toEqual({ kind: 'enter' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each<{ label: string; token: unknown }>([
    { label: 'not shaped like a token', token: 'not a token' },
    { label: 'too long', token: `${'a'.repeat(TOKEN_MAX_BYTES)}.b.c` },
    { label: 'a number', token: 7 },
  ])('[lpw-14.10] enters without a token that is $label', async ({ token }) => {
    const post = postOf(said(200, { rule: 'password', admitted: true, token }));
    expect(await knock(post, {})).toEqual({ kind: 'enter' });
  });

  it('[lpw-14.10] enters a server that has no door', async () => {
    expect(await knock(postOf({ status: 404, body: '' }), {})).toEqual({ kind: 'enter' });
  });

  it.each([
    { why: 'required', answer: said(REQUIRED.status, REQUIRED.body) },
    { why: 'wrong', answer: said(WRONG_PASSWORD.status, WRONG_PASSWORD.body) },
    { why: 'locked', answer: said(LOCKED.status, LOCKED.body) },
  ])('[lpw-14.10] says the password is $why', async ({ why, answer }) => {
    expect(await knock(postOf(answer), { password: WRONG })).toEqual({ kind: 'password', why });
  });

  it("[lpw-14.10] says the server's certificate was refused", async () => {
    expect(await knock(postOf(new Error(PIN_REFUSED)), {})).toEqual({ kind: 'certificate' });
  });

  it.each([
    { label: 'nothing answers', answer: new Error('connect ECONNREFUSED (test)') },
    { label: 'a 200 is not JSON', answer: { status: 200, body: '<html>' } },
    { label: 'a 200 is a list', answer: { status: 200, body: '[]' } },
    { label: 'a 200 is null', answer: { status: 200, body: 'null' } },
    { label: 'a 401 is not JSON', answer: { status: 401, body: '' } },
    { label: 'a 403 is not JSON', answer: { status: 403, body: '' } },
  ])('[lpw-14.10] says the server is away when $label', async ({ answer }) => {
    expect(await knock(postOf(answer), {})).toEqual({ kind: 'away' });
  });

  it.each([
    { label: 'a busy 503', answer: said(BUSY.status, BUSY.body) },
    { label: 'a closed 503', answer: said(CLOSED.status, CLOSED.body) },
    { label: 'an unavailable 503', answer: said(503, { error: 'unavailable' }) },
    { label: 'a 503 that is not JSON', answer: { status: 503, body: '<html>' } },
    { label: 'an empty 503', answer: { status: 503, body: '' } },
    { label: 'a bad-request 400', answer: said(BAD_REQUEST.status, BAD_REQUEST.body) },
    { label: 'a 400 that is not JSON', answer: { status: 400, body: '<html>' } },
    { label: 'an empty 400', answer: { status: 400, body: '' } },
  ])('[lpw-14.10] says the door refused, asking once, for $label', async ({ answer }) => {
    const post = postOf(answer);
    const outcome = await knock(post, { token: JOINER_TOKEN, password: RIGHT });
    expect(outcome).toEqual({ kind: 'refused' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('[lpw-14.10] asks once more without a token the server does not know', async () => {
    const post = postOf(
      said(401, { error: 'bad-token' }),
      said(200, { rule: 'password', admitted: true, token: MINTED_TOKEN }),
    );
    const outcome = await knock(post, { token: JOINER_TOKEN, password: RIGHT });
    expect(outcome).toEqual({ kind: 'enter', token: MINTED_TOKEN });
    expect(post.mock.calls.map(([, token]) => token)).toEqual([JOINER_TOKEN, undefined]);
    expect(post.mock.calls.map(([body]) => JSON.parse(body) as unknown)).toEqual([
      { password: RIGHT },
      { password: RIGHT },
    ]);
  });

  it('[lpw-14.10] does not ask a third time', async () => {
    const badToken = said(401, { error: 'bad-token' });
    const post = postOf(badToken, badToken, said(200, { admitted: true }));
    expect(await knock(post, { token: JOINER_TOKEN })).toEqual({ kind: 'away' });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('[lpw-14.10] sends the password in the body alone, and none when it has none', async () => {
    const post = postOf(said(429, {}), said(429, {}));
    await knock(post, { password: RIGHT });
    await knock(post, {});
    const calls = post.mock.calls.map(([body, token]) => [JSON.parse(body) as unknown, token]);
    expect(calls).toEqual([
      [{ password: RIGHT }, undefined],
      [{}, undefined],
    ]);
  });

  it("[lpw-14.10] reads the door's own answers: asked, wrong, right, then known", async () => {
    const { door } = setUp();
    const post: DoorPost = (body, token) =>
      door.answer({
        address: HOME,
        authorization: token === undefined ? undefined : `Bearer ${token}`,
        body,
      });
    expect(await knock(post, {})).toEqual({ kind: 'password', why: 'required' });
    expect(await knock(post, { password: WRONG })).toEqual({ kind: 'password', why: 'wrong' });
    expect(await knock(post, { password: RIGHT })).toEqual({ kind: 'enter', token: MINTED_TOKEN });
    expect(await knock(post, { token: MINTED_TOKEN })).toEqual({ kind: 'enter' });
  });
});

describe("the shell's knock beside the page's", () => {
  it('says the certificate was refused when it is the second request that is acs-18.4', async () => {
    const post = postOf(said(401, { error: 'bad-token' }), new Error(PIN_REFUSED));
    expect(await knock(post, { token: JOINER_TOKEN })).toEqual({ kind: 'certificate' });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('keeps nothing of a refused certificate for the next knock acs-18.4', async () => {
    const refusing = postOf(said(401, { error: 'bad-token' }), new Error(PIN_REFUSED));
    expect(await knock(refusing, { token: JOINER_TOKEN })).toEqual({ kind: 'certificate' });
    const silent = postOf(new Error('connect ECONNREFUSED (test)'));
    expect(await knock(silent, {})).toEqual({ kind: 'away' });
    const open = postOf(said(200, { rule: 'open', admitted: true }));
    expect(await knock(open, {})).toEqual({ kind: 'enter' });
  });

  it.each([
    { kind: 'certificate', message: PIN_REFUSED },
    { kind: 'away', message: 'no agent (test)' },
  ])('answers $kind for a post that throws before it answers acs-18.4', async ({
    kind,
    message,
  }) => {
    const post: DoorPost = () => {
      throw new Error(message);
    };
    expect(await knock(post, { password: RIGHT })).toEqual({ kind });
  });

  it.each([
    { label: 'busy', answer: said(BUSY.status, BUSY.body) },
    { label: 'closed', answer: said(CLOSED.status, CLOSED.body) },
    { label: 'unavailable', answer: said(503, { error: 'unavailable' }) },
  ])('answers refused and nothing more for a door that is $label acs-18.4', async ({ answer }) => {
    expect(await knock(postOf(answer), {})).toStrictEqual({ kind: 'refused' });
  });

  it.each<{ label: string; value: unknown; shaped: boolean }>([
    { label: 'a signed token', value: JOINER_TOKEN, shaped: true },
    { label: 'three short segments', value: ['a-a', 'b_b', 'c9C'].join('.'), shaped: true },
    { label: '4096 bytes', value: `${'a'.repeat(4092)}.b.c`, shaped: true },
    { label: '4097 bytes', value: `${'a'.repeat(4093)}.b.c`, shaped: false },
    { label: 'two segments', value: 'aaa.bbb', shaped: false },
    { label: 'four segments', value: 'aaa.bbb.ccc.ddd', shaped: false },
    { label: 'an empty segment', value: 'aaa..ccc', shaped: false },
    { label: 'padding', value: 'aaa.bbb.cc=', shaped: false },
    { label: 'a trailing newline', value: 'aaa.bbb.ccc\n', shaped: false },
    {
      label: 'a letter outside ASCII',
      value: `aa${String.fromCharCode(0xe9)}.bbb.ccc`,
      shaped: false,
    },
    { label: 'the empty string', value: '', shaped: false },
    { label: 'undefined', value: undefined, shaped: false },
    { label: 'null', value: null, shaped: false },
    { label: 'a number', value: 7, shaped: false },
    { label: 'a list', value: [JOINER_TOKEN], shaped: false },
  ])('reads the shape of $label as the page does acs-18.4', ({ value, shaped }) => {
    expect(isTokenShaped(value)).toBe(shaped);
    expect(isTokenShapedInPage(value)).toBe(shaped);
  });

  it('reads the shape of any text of base64url segments and dots as the page does acs-18.4', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const segment = fc.string({ unit: fc.constantFrom(...alphabet), maxLength: 6 });
    const text = fc.array(segment, { maxLength: 5 }).map((segments) => segments.join('.'));
    fc.assert(
      fc.property(text, (value) => {
        expect(isTokenShapedInPage(value)).toBe(isTokenShaped(value));
      }),
    );
  });
});
