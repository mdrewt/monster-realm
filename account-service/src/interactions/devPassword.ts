import { argon2, argon2Sync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Adapter } from 'oidc-provider';
import { devSubject } from '../claims.ts';
import { addressLimitKey, createRateLimiter, type RateLimiter } from '../rateLimit.ts';
import type { StoreAdapter } from '../store/sqliteAdapter.ts';
import type { Account, PasswordStep, SignInOutcome } from './router.ts';

export const PASSWORD_FAILURE_LIMIT = 5;
export const PASSWORD_FAILURE_WINDOW_SECONDS = 600;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_PASSWORD_LENGTH = 128;
/** libuv runs hashes on four threads that token signing shares; more attempts than this are told to come back. */
export const MAX_CONCURRENT_HASHES = 4;
/** One source address holds at most this many of them, so its attempts leave threads for another's. */
export const MAX_CONCURRENT_HASHES_PER_ADDRESS = 2;

export interface DevAccount {
  readonly sub: string;
  readonly email: string;
  readonly entitled: boolean;
}

export class DevAccountError extends Error {
  readonly reason: 'invalid-email' | 'exists' | 'unknown' | 'changed';

  constructor(reason: 'invalid-email' | 'unknown');
  /** `email` names the account the command was refused on. */
  constructor(reason: 'exists' | 'changed', email: string);
  constructor(reason: DevAccountError['reason'], email?: string) {
    super(
      {
        'invalid-email': 'that is not an email address this service accepts',
        exists: `an account with the email ${email} already exists`,
        unknown: 'no account has that email',
        changed: `the account ${email} changed while this command ran; nothing was written, so run it again`,
      }[reason],
    );
    this.name = 'DevAccountError';
    this.reason = reason;
  }
}

/**
 * The dev accounts of one store. Only the admin command writes them. Each write lands only over
 * the record it read, so of two commands that read one account's record the later write is
 * refused ('exists' or 'changed') and changes nothing.
 */
export interface DevAccounts {
  /** Makes an account with a generated password, returned once; refuses an email that has one. */
  create(
    email: string,
    options: { readonly entitled: boolean },
  ): Promise<{ readonly account: DevAccount; readonly password: string }>;
  /** Replaces the password with a generated one; the subject and the flag stay. */
  resetPassword(
    email: string,
  ): Promise<{ readonly account: DevAccount; readonly password: string }>;
  setEntitled(email: string, entitled: boolean): Promise<DevAccount>;
  find(email: string): Promise<DevAccount | undefined>;
}

const MODEL = 'DevAccount';

// OWASP's argon2id minimum: 19 MiB, two passes, one lane.
const MEMORY_KIB = 19_456;
const PASSES = 2;
const PARALLELISM = 1;
const SALT_BYTES = 16;
const TAG_BYTES = 32;
// What a stored hash may ask verifyPassword to spend.
const MAX_MEMORY_KIB = 65_536;
const MAX_PASSES = 10;
const MAX_PARALLELISM = 4;
const PHC =
  /^\$argon2id\$v=19\$m=([1-9]\d{0,7}),t=([1-9]\d?),p=([1-9])\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/;

const EMAIL = /^[^\s@]+@[^\s@]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

interface StoredAccount extends DevAccount {
  readonly passwordHash: string;
  /** The epoch second the password was last reset; 0 for one never reset. */
  readonly passwordChangedAt: number;
}

/** An argon2id hash in the PHC string format, under a fresh 16-byte salt. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const tag = await derive(password, salt, MEMORY_KIB, PASSES, PARALLELISM);
  return phc(salt, tag);
}

/**
 * Whether `password` is the one `hash` was made from, recomputed under the parameters and salt
 * the string carries. False, never a throw, for a string that is not this module's format or asks
 * for more work than a stored hash may.
 */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  const match = PHC.exec(hash);
  if (match === null) return false;
  const [memory, passes, parallelism] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (memory > MAX_MEMORY_KIB || passes > MAX_PASSES || parallelism > MAX_PARALLELISM) return false;
  const salt = Buffer.from(match[4] as string, 'base64');
  const expected = Buffer.from(match[5] as string, 'base64');
  if (salt.length !== SALT_BYTES || expected.length !== TAG_BYTES) return false;
  try {
    return timingSafeEqual(await derive(password, salt, memory, passes, parallelism), expected);
  } catch {
    // argon2 refuses the parameters (less memory than its lanes need).
    return false;
  }
}

export function devAccounts(adapter: (model: string) => StoreAdapter): DevAccounts {
  const records = adapter(MODEL);

  const read = async (
    email: string,
  ): Promise<{ readonly id: string; readonly stored: StoredAccount; readonly version: string }> => {
    const id = normaliseEmail(email);
    if (id === undefined) throw new DevAccountError('invalid-email');
    const found = await records.findVersioned(id);
    const stored = parseRecord(found?.payload);
    if (found === undefined || stored === undefined) throw new DevAccountError('unknown');
    return { id, stored, version: found.version };
  };
  /** Writes the account as record `id` over `version` (undefined: only while it has no record). */
  const write = (
    id: string,
    account: StoredAccount,
    version: string | undefined,
  ): Promise<boolean> =>
    records.upsertIf(
      id,
      {
        uid: account.sub,
        email: account.email,
        passwordHash: account.passwordHash,
        entitled: account.entitled,
        // Absent reads as 0, so a password that was never reset writes no key.
        ...(account.passwordChangedAt > 0 ? { passwordChangedAt: account.passwordChangedAt } : {}),
      },
      version,
    );
  const update = async (
    email: string,
    change: (stored: StoredAccount) => StoredAccount,
  ): Promise<StoredAccount> => {
    const { id, stored, version } = await read(email);
    const account = change(stored);
    if (!(await write(id, account, version))) throw new DevAccountError('changed', id);
    return account;
  };

  return {
    async create(email, options) {
      const id = normaliseEmail(email);
      if (id === undefined) throw new DevAccountError('invalid-email');
      const password = generatePassword();
      const passwordHash = await hashPassword(password);
      const account: StoredAccount = {
        sub: devSubject(randomUUID()),
        email: id,
        entitled: options.entitled,
        passwordHash,
        passwordChangedAt: 0,
      };
      if (!(await write(id, account, undefined))) throw new DevAccountError('exists', id);
      return { account: published(account), password };
    },
    async resetPassword(email) {
      const password = generatePassword();
      const passwordHash = await hashPassword(password);
      // Whole seconds, as a token's `iat` and `authTime` are: the provider refuses a code or
      // refresh token issued, or signed in for, in an earlier second.
      const passwordChangedAt = Math.floor(Date.now() / 1000);
      const account = await update(email, (stored) => ({
        ...stored,
        passwordHash,
        passwordChangedAt,
      }));
      return { account: published(account), password };
    },
    async setEntitled(email, entitled) {
      return published(await update(email, (stored) => ({ ...stored, entitled })));
    },
    async find(email) {
      const id = normaliseEmail(email);
      if (id === undefined) return undefined;
      const stored = parseRecord(await records.find(id));
      return stored === undefined ? undefined : published(stored);
    },
  };
}

/**
 * The password step of the dev sign-in. An email with no account costs the same hash and gets the
 * same answers as a wrong password, and a slot of the failure limit is taken before the hash is
 * computed, so neither an answer nor a burst of parallel guesses tells whether an account exists
 * or gets past the limit.
 *
 * Failures are counted per email and source address (`addressLimitKey`): what one address fails
 * locks an email for that address alone. One address holds at most
 * `MAX_CONCURRENT_HASHES_PER_ADDRESS` of the hashes in flight.
 */
export function devPasswordStep(
  adapter: (model: string) => Adapter,
  deps: {
    readonly failures?: RateLimiter;
    readonly verifyPassword?: (hash: string, password: string) => Promise<boolean>;
  } = {},
): PasswordStep {
  const records = adapter(MODEL);
  const failures =
    deps.failures ??
    createRateLimiter({
      limit: PASSWORD_FAILURE_LIMIT,
      windowSeconds: PASSWORD_FAILURE_WINDOW_SECONDS,
    });
  const verify = deps.verifyPassword ?? verifyPassword;
  const hashOfNobody = unknownAccountHash();
  let hashing = 0;
  /** The attempts inside the hash per address key; a key with none has no entry. */
  const hashingFrom = new Map<string, number>();

  return {
    kind: 'password',
    async attempt(email, password, address): Promise<SignInOutcome> {
      const id = normaliseEmail(email);
      if (id === undefined || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
        return { kind: 'refused' };
      }
      const source = addressLimitKey(address);
      const held = hashingFrom.get(source) ?? 0;
      if (hashing >= MAX_CONCURRENT_HASHES || held >= MAX_CONCURRENT_HASHES_PER_ADDRESS) {
        return { kind: 'busy' };
      }
      // An email holds no white space, so the first space ends it whatever follows.
      const pair = `${id} ${source}`;
      if (!failures.take(pair)) return { kind: 'locked' };
      hashing += 1;
      hashingFrom.set(source, held + 1);
      let account: StoredAccount | undefined;
      let right: boolean;
      try {
        account = parseRecord(await records.find(id));
        right = await verify(account?.passwordHash ?? hashOfNobody, password);
      } finally {
        hashing -= 1;
        const left = (hashingFrom.get(source) ?? 1) - 1;
        if (left > 0) hashingFrom.set(source, left);
        else hashingFrom.delete(source);
      }
      if (account === undefined || !right) return { kind: 'refused' };
      failures.giveBack(pair);
      return account.entitled ? { kind: 'signed-in', sub: account.sub } : { kind: 'not-owned' };
    },
    async account(sub): Promise<Account | undefined> {
      const stored = parseRecord(await records.findByUid(sub));
      return stored === undefined
        ? undefined
        : {
            sub: stored.sub,
            entitled: stored.entitled,
            passwordChangedAt: stored.passwordChangedAt,
          };
    },
  };
}

let nobody: string | undefined;

/** A hash of a random value nobody holds, under the parameters of a real one; made once. */
function unknownAccountHash(): string {
  if (nobody === undefined) {
    const salt = randomBytes(SALT_BYTES);
    nobody = phc(
      salt,
      argon2Sync('argon2id', {
        message: randomBytes(32),
        nonce: salt,
        parallelism: PARALLELISM,
        tagLength: TAG_BYTES,
        memory: MEMORY_KIB,
        passes: PASSES,
      }),
    );
  }
  return nobody;
}

function derive(
  password: string,
  salt: Buffer,
  memory: number,
  passes: number,
  parallelism: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message: Buffer.from(password, 'utf8'),
        nonce: salt,
        parallelism,
        tagLength: TAG_BYTES,
        memory,
        passes,
      },
      (error, tag) => {
        if (error) reject(error);
        else resolve(tag);
      },
    );
  });
}

function phc(salt: Buffer, tag: Buffer): string {
  const unpadded = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${MEMORY_KIB},t=${PASSES},p=${PARALLELISM}$${unpadded(salt)}$${unpadded(tag)}`;
}

function generatePassword(): string {
  return randomBytes(18).toString('base64url');
}

/** The form an email is stored and compared in, or undefined for one this service does not accept. */
function normaliseEmail(email: string): string | undefined {
  const normalised = email.normalize('NFKC').toLowerCase();
  if (normalised.length < 3 || normalised.length > MAX_EMAIL_LENGTH) return undefined;
  if (!EMAIL.test(normalised) || CONTROL.test(normalised)) return undefined;
  return normalised;
}

function parseRecord(payload: unknown): StoredAccount | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const {
    uid,
    email,
    passwordHash,
    entitled,
    passwordChangedAt = 0,
  } = payload as Record<string, unknown>;
  if (
    typeof uid !== 'string' ||
    typeof email !== 'string' ||
    typeof passwordHash !== 'string' ||
    typeof entitled !== 'boolean' ||
    !Number.isSafeInteger(passwordChangedAt) ||
    (passwordChangedAt as number) < 0
  ) {
    return undefined;
  }
  return {
    sub: uid,
    email,
    passwordHash,
    entitled,
    passwordChangedAt: passwordChangedAt as number,
  };
}

function published(account: StoredAccount): DevAccount {
  return { sub: account.sub, email: account.email, entitled: account.entitled };
}
