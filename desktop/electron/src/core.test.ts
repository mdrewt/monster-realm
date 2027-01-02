// The shared vector files (desktop/shell-core/vectors), run against the wasm build through ./core.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OWNERSHIP_STORE_URL } from '../../../client/src/ui/claimModel';
import * as core from './core';

interface NamedCase {
  readonly name: string;
}

function readCases<T extends NamedCase>(file: string): readonly T[] {
  const text = readFileSync(
    new URL(`../../shell-core/vectors/${file}.json`, import.meta.url),
    'utf8',
  );
  return JSON.parse(text) as T[];
}

/** Runs every case; returns one line per failing case so a failure lists them all. */
function failures<T extends NamedCase>(
  cases: readonly T[],
  run: (c: T) => string | undefined,
): string[] {
  const out: string[] = [];
  for (const c of cases) {
    let why: string | undefined;
    try {
      why = run(c);
    } catch (error) {
      why = `threw ${String(error)}`;
    }
    if (why !== undefined) out.push(`${c.name}: ${why}`);
  }
  return out;
}

function same(expected: unknown, got: unknown): string | undefined {
  return Object.is(expected, got)
    ? undefined
    : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`;
}

/** A refusal's reason, or a marker that the throw was not an Error. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : `<not an Error: ${String(error)}>`;
}

/** Undefined when `ask` throws an Error with a reason; else what it did instead. */
function notRefused(ask: () => string): string | undefined {
  let answer: string;
  try {
    answer = ask();
  } catch (error) {
    return error instanceof Error && error.message !== ''
      ? undefined
      : `threw without a reason: ${String(error)}`;
  }
  return `expected a refusal, got ${JSON.stringify(answer)}`;
}

function expectAllPass<T extends NamedCase>(file: string, run: (c: T) => string | undefined): void {
  const cases = readCases<T>(file);
  expect(cases.length).toBeGreaterThan(0);
  expect(failures(cases, run)).toEqual([]);
}

interface ServedFileCase extends NamedCase {
  readonly path: string;
  readonly files: string[];
  readonly expect: number | null;
}
interface ContentTypeCase extends NamedCase {
  readonly file: string;
  readonly expect: string | null;
}
interface WorldOriginCase extends NamedCase {
  readonly uri: string;
  readonly expect: { readonly origin: string } | { readonly refused: string };
}
interface PolicyCase extends NamedCase {
  readonly uri?: string;
  readonly launcher?: boolean;
  readonly telemetry?: string;
  readonly refused?: boolean;
  readonly expect?: string;
  /** An account service; the case is about it alone when there is one. */
  readonly account_service?: string;
  /** That service's origin, written again. */
  readonly origin?: string;
  /** The referrer policy of a page that names it. */
  readonly referrer?: string;
}
interface PrivateDocumentCase extends NamedCase {
  readonly uri: string;
  readonly db: string;
  readonly expect: string;
}
interface PinnedDocumentCase extends NamedCase {
  readonly uri: string;
  readonly db: string;
  readonly fingerprint: string;
  readonly expect: { readonly document: string } | { readonly refused: string };
}
interface OfficialDocumentCase extends NamedCase {
  readonly uri: string;
  readonly db: string;
  readonly expect: { readonly document: string } | { readonly refused: string };
}
interface AnswerRequestCase extends NamedCase {
  readonly method: string;
  readonly url: string;
  readonly scheme: string;
  readonly host: string;
  readonly files: string[];
  readonly policy: string | null;
  /** Whether the site asks for the allowlist header; absent is no. */
  readonly allowlist?: boolean;
  readonly expect: {
    readonly status: number;
    readonly file: string | null;
    readonly content_type: string | null;
    readonly csp: string;
    /** The allowlist header's text; absent is no such header. */
    readonly allowlist?: string | null;
  };
}
interface ExternalCase extends NamedCase {
  readonly url: string;
  readonly expect: boolean;
}
interface ExternalOpenCase extends NamedCase {
  readonly url: string;
  readonly since_last_ms: number | null;
  readonly expect: boolean;
}
interface BundleFileCase extends NamedCase {
  readonly file: string;
  readonly expect: string | null;
}
interface SavedFileCase extends NamedCase {
  readonly file_name: string;
  readonly mime_type: string;
  readonly byte_len: number;
  readonly expect: string | null;
}

describe('shell-core vectors through the wasm build', () => {
  it('[lpw-11.4] served_file answers only listed, typed, non-config names byte for byte', () => {
    expectAllPass<ServedFileCase>('served_file', (c) =>
      same(c.expect ?? undefined, core.served_file(c.path, [...c.files])),
    );
  });

  it('[lpw-11.4] content_type answers by the exact lower-case extension', () => {
    expectAllPass<ContentTypeCase>('content_type', (c) =>
      same(c.expect ?? undefined, core.content_type(c.file)),
    );
  });

  it('[lpw-11.3] world_origin answers the canonical origin or throws the exact reason', () => {
    expectAllPass<WorldOriginCase>('world_origin', (c) => {
      let got: { origin: string } | { refused: string };
      try {
        got = { origin: core.world_origin(c.uri) };
      } catch (error) {
        got = { refused: reasonOf(error) };
      }
      return JSON.stringify(got) === JSON.stringify(c.expect)
        ? undefined
        : `expected ${JSON.stringify(c.expect)}, got ${JSON.stringify(got)}`;
    });
  });

  it('[lpw-11.3] the game policy names only its world in connect-src and the launcher policy connects nowhere', () => {
    expectAllPass<PolicyCase>('policy', (c) => {
      if (c.account_service !== undefined) return undefined;
      if (c.launcher === true) return same(c.expect, core.launcher_policy());
      const { uri, telemetry } = c;
      if (uri === undefined) return 'the case has neither uri nor launcher';
      if (c.refused !== true) return same(c.expect, core.content_security_policy(uri, telemetry));
      if (telemetry === undefined) return 'the refused case has no telemetry';
      core.content_security_policy(uri); // the world alone is accepted, so the endpoint is refused
      return (
        notRefused(() => core.telemetry_origin(telemetry)) ??
        notRefused(() => core.content_security_policy(uri, telemetry))
      );
    });
  });

  it('[lpw-16.4] a policy asked for without an endpoint is the original text', () => {
    const originals = readCases<PolicyCase>('policy').filter(
      (c) => c.uri !== undefined && c.telemetry === undefined && c.account_service === undefined,
    );
    expect(originals).toHaveLength(3);
    expect(
      failures(originals, ({ uri = '', expect: text }) => {
        return (
          same(text, core.content_security_policy(uri)) ??
          same(text, core.content_security_policy(uri, undefined))
        );
      }),
    ).toEqual([]);
  });

  it('[lpw-16.4] telemetry_origin answers the lower-case origin without its final slash', () => {
    expect(core.telemetry_origin('HTTPS://Otlp.Example:4318/')).toBe('https://otlp.example:4318');
  });

  it('[lpw-16.4] a refused endpoint gives no policy', () => {
    const uri = 'ws://127.0.0.1:3000';
    expect(core.content_security_policy(uri, 'https://a')).toContain(' https://a;');
    expect(() => core.content_security_policy(uri, 'https://a;x')).toThrow(Error);
  });

  it('[lpw-16.4] a refused world gives no policy, whatever the endpoint', () => {
    expect(core.telemetry_origin('https://otlp.example')).toBe('https://otlp.example');
    expect(() => core.content_security_policy('ws://a;x', 'https://otlp.example')).toThrow(Error);
  });

  it('[lpw-11.5] private_document is the exact private, desktop document', () => {
    expectAllPass<PrivateDocumentCase>('private_document', (c) =>
      same(c.expect, core.private_document(c.uri, c.db)),
    );
  });

  it('[lpw-18.3] pinned_document is the exact document with its fingerprint or throws the exact reason', () => {
    expectAllPass<PinnedDocumentCase>('pinned_document', (c) => {
      let got: { document: string } | { refused: string };
      try {
        got = { document: core.pinned_document(c.uri, c.db, c.fingerprint) };
      } catch (error) {
        got = { refused: reasonOf(error) };
      }
      return same(JSON.stringify(c.expect), JSON.stringify(got));
    });
  });

  it('[acs-12.1] official_document is the exact official document or throws the exact reason', () => {
    expectAllPass<OfficialDocumentCase>('official_document', (c) => {
      let got: { document: string } | { refused: string };
      try {
        got = { document: core.official_document(c.uri, c.db) };
      } catch (error) {
        got = { refused: reasonOf(error) };
      }
      return same(JSON.stringify(c.expect), JSON.stringify(got));
    });
  });

  it('[rb-181.2] answer_request answers the status, the listed file and every header in order', () => {
    expectAllPass<AnswerRequestCase>('answer_request', (c) => {
      const answer = core.answer_request(
        c.method,
        c.url,
        c.scheme,
        c.host,
        [...c.files],
        c.policy ?? undefined,
        c.allowlist ?? false,
      );
      const { status, file, headers } = answer;
      answer.free();
      const { allowlist, content_type } = c.expect;
      const expected = [
        ['Content-Security-Policy', c.expect.csp],
        ['X-Content-Type-Options', 'nosniff'],
        ['Permissions-Policy', core.permissions_policy()],
        ...(typeof allowlist === 'string' ? [['Connection-Allowlist', allowlist]] : []),
        ...(content_type === null ? [] : [['Content-Type', content_type]]),
      ].flat();
      return (
        same(c.expect.status, status) ??
        same(c.expect.file ?? undefined, file === undefined ? undefined : c.files[file]) ??
        same(JSON.stringify(expected), JSON.stringify(headers))
      );
    });
  });

  it('[rb-181.2] external_open_allowed admits only the store page, a second after the last', () => {
    expectAllPass<ExternalOpenCase>('external_open', (c) =>
      same(c.expect, core.external_open_allowed(c.url, c.since_last_ms ?? undefined)),
    );
  });

  it('[rb-181.2] external_open_allowed admits only the listed address when none was opened yet', () => {
    expectAllPass<ExternalCase>('external', (c) =>
      same(c.expect, core.external_open_allowed(c.url, undefined)),
    );
  });

  it('[rb-181.2] bundle_file_refusal gives the first failing reason, or none', () => {
    expectAllPass<BundleFileCase>('bundle_file', (c) =>
      same(c.expect ?? undefined, core.bundle_file_refusal(c.file)),
    );
  });

  it('[lpw-11.3] saved_file_refusal gives the first failing reason, or none', () => {
    expectAllPass<SavedFileCase>('saved_file', (c) =>
      same(
        c.expect ?? undefined,
        core.saved_file_refusal(c.file_name, c.mime_type, BigInt(c.byte_len)),
      ),
    );
  });
});

describe('the account service through the wasm build', () => {
  const SERVICE_REFUSED =
    'the account service must be https://host[:port], or http:// on localhost or 127.0.0.1';
  const WORLD = 'wss://friends.example.com:8443';

  /** The refused, or the accepted, account services of the policy vectors. */
  function serviceCases(refused: boolean): (PolicyCase & { readonly account_service: string })[] {
    return readCases<PolicyCase>('policy').flatMap((c) =>
      c.account_service !== undefined && (c.refused === true) === refused
        ? [{ ...c, account_service: c.account_service }]
        : [],
    );
  }

  /** What `ask` is refused with, or what it answered. */
  function refusedWith(ask: () => string): string {
    try {
      return `<answered: ${ask()}>`;
    } catch (error) {
      return reasonOf(error);
    }
  }

  it('account_service_origin answers the origin written again acs-17.6', () => {
    const cases = serviceCases(false);
    expect(cases.length).toBeGreaterThan(0);
    expect(
      failures(cases, (c) => same(c.origin, core.account_service_origin(c.account_service))),
    ).toEqual([]);
  });

  it('browser_page_policy names the world and the service acs-17.6', () => {
    const cases = serviceCases(false).filter(({ uri }) => uri !== undefined);
    expect(cases.length).toBeGreaterThan(0);
    expect(
      failures(cases, ({ uri = '', account_service, expect: text }) =>
        same(text, core.browser_page_policy(uri, account_service)),
      ),
    ).toEqual([]);
  });

  it('referrer_policy follows the scheme of the service acs-17.6', () => {
    const cases = serviceCases(false);
    expect(new Set(cases.map(({ referrer }) => referrer)).size).toBe(2);
    expect(
      failures(cases, (c) => same(c.referrer, core.referrer_policy(c.account_service))),
    ).toEqual([]);
  });

  it.each<{ label: string; ask: (service: string) => string }>([
    { label: 'account_service_origin', ask: (service) => core.account_service_origin(service) },
    { label: 'browser_page_policy', ask: (service) => core.browser_page_policy(WORLD, service) },
    { label: 'referrer_policy', ask: (service) => core.referrer_policy(service) },
  ])('$label throws the one reason for a refused service acs-17.6', ({ ask }) => {
    const cases = serviceCases(true);
    expect(cases.length).toBeGreaterThan(0);
    expect(
      failures(cases, (c) =>
        same(
          SERVICE_REFUSED,
          refusedWith(() => ask(c.account_service)),
        ),
      ),
    ).toEqual([]);
  });

  it("browser_page_policy throws world_origin's reason for a refused world acs-17.6", () => {
    const service = 'https://auth.example.com';
    const world = 'wss://a;x';
    expect(core.browser_page_policy(WORLD, service)).toContain(` ${service};`);
    expect(refusedWith(() => core.browser_page_policy(world, service))).toBe(
      refusedWith(() => core.world_origin(world)),
    );
  });
});

describe('the client store link', () => {
  it('[lpw-11.3] the store page the client opens is allowed out of the shell', () => {
    expect(core.external_open_allowed(OWNERSHIP_STORE_URL, undefined)).toBe(true);
  });
});

/** Salt bytes 0, 1, 2, … */
const COUNTING_SALT = Uint8Array.from({ length: 16 }, (_, i) => i);
const PHRASE = 'correct horse battery staple';
const [A_UML, O_UML, U_UML, I_UML] = [0xe4, 0xf6, 0xfc, 0xef].map((c) => String.fromCharCode(c));

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

// The answers of Node's own crypto.argon2Sync: argon2id, 19456 KiB, 2 passes, 1 lane, 32 bytes.
const KNOWN = [
  {
    label: 'a phrase',
    text: PHRASE,
    salt: COUNTING_SALT,
    tag: '818259b6310026a8e0dbac5d2e6927abcfdb07b32258fac4f61b18b80f929085',
  },
  {
    label: 'the phrase with another last letter',
    text: 'correct horse battery staplf',
    salt: COUNTING_SALT,
    tag: '207fbae75e7edb4031900f18b47a8c59bac26bd3856ec4556d365fe8b2da462e',
  },
  {
    label: 'letters outside ASCII and a salt of 32 bytes',
    text: `p${A_UML}ssw${O_UML}rd-${U_UML}n${I_UML}code`,
    salt: new Uint8Array(32).fill(0xa5),
    tag: 'c5cfb1a10200c732c4488eefd576faa57800b3a2944dedf3cdd978044eac210f',
  },
];

describe('password_hash', () => {
  it.each(KNOWN)('[lpw-14.6] gives the known Argon2id answer for $label', ({ text, salt, tag }) => {
    expect(hex(core.password_hash(text, salt))).toBe(tag);
  });

  it.each([
    { label: 'an empty password', text: '', salt: COUNTING_SALT },
    { label: 'a salt of 15 bytes', text: PHRASE, salt: new Uint8Array(15).fill(7) },
    { label: 'a salt of 65 bytes', text: PHRASE, salt: new Uint8Array(65).fill(7) },
  ])('[lpw-14.6] throws for $label', ({ text, salt }) => {
    expect(core.password_hash(PHRASE, new Uint8Array(64).fill(7))).toHaveLength(32);
    expect(() => core.password_hash(text, salt)).toThrow(Error);
  });
});

describe('passwordHasher', () => {
  it('[lpw-14.6] hashes as password_hash does', async () => {
    const hasher = core.passwordHasher();
    try {
      expect(hex(await hasher.hash(PHRASE, COUNTING_SALT))).toBe(KNOWN[0]?.tag);
    } finally {
      await hasher.close();
    }
  });

  it('[lpw-14.6] answers hashes asked together in the order they were asked', async () => {
    const hasher = core.passwordHasher();
    const answered: string[] = [];
    try {
      await Promise.all(
        KNOWN.map(async ({ text, salt }) => {
          answered.push(hex(await hasher.hash(text, salt)));
        }),
      );
      expect(answered).toEqual(KNOWN.map(({ tag }) => tag));
    } finally {
      await hasher.close();
    }
  });

  it('[lpw-14.6] rejects a refused input and hashes the next one', async () => {
    const hasher = core.passwordHasher();
    try {
      await expect(hasher.hash('', COUNTING_SALT)).rejects.toThrow();
      expect(hex(await hasher.hash(PHRASE, COUNTING_SALT))).toBe(KNOWN[0]?.tag);
    } finally {
      await hasher.close();
    }
  });

  it('[lpw-14.6] rejects every hash once it is closed', async () => {
    const hasher = core.passwordHasher();
    let hashed: Uint8Array;
    try {
      hashed = await hasher.hash(PHRASE, COUNTING_SALT);
    } finally {
      await hasher.close();
    }
    expect(hashed).toHaveLength(32);
    await expect(hasher.hash(PHRASE, COUNTING_SALT)).rejects.toThrow();
  });
});
