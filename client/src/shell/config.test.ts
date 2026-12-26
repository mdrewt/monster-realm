// @vitest-environment happy-dom
// shell/config — the session constants resolved once at module scope. Each test imports the
// module fresh (after resetModules) so the values are the ones its own import computed. The
// connection target comes from the page global the shell document sets; a test that sets it
// deletes it again in afterEach, so every other test sees no document.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  content_version,
  deletion_grace_ms_default,
  party_size,
  party_slot_none,
  protocol_version,
  step_ms,
  too_early_ms,
  turn_ms,
} from '../../../client-wasm/pkg/client_wasm.js';
import { resolveDevLogLevel } from '../net/devLog';
import { SHELL_CONFIG_GLOBAL } from '../net/shellDocument';
import { SHELL_HOST_GLOBAL } from '../platform/shellHost';

const loadConfig = async () => {
  vi.resetModules();
  return import('./config');
};

/** Put `doc` on the page global the way `/shell-config.js` does. */
const setShellDocument = (doc: unknown): void => {
  (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = doc;
};

/** Build-time env values that differ from every document below, so reading them shows. */
const stubBuildEnv = (): void => {
  vi.stubEnv('VITE_STDB_URI', 'ws://env-host.example:9999');
  vi.stubEnv('VITE_STDB_DB', 'env-realm');
};

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
  delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('shell config constants', () => {
  it('takes every game-core constant from the wasm exports and fixes ZONE_ID at 0', async () => {
    const c = await loadConfig();
    expect(c.ZONE_ID).toBe(0);
    expect(c.STEP_MS).toBe(step_ms());
    expect(c.PARTY_SIZE).toBe(party_size());
    expect(c.PARTY_SLOT_NONE).toBe(party_slot_none());
    expect(c.DELETION_GRACE_MS_DEFAULT).toBe(deletion_grace_ms_default());
    // The protocol this client speaks, read once beside the other wasm constants.
    expect(c.PROTOCOL_VERSION).toBe(protocol_version());
    // The content version this client was built with, from the same wasm pkg.
    expect(c.CONTENT_VERSION).toBe(content_version());
  });

  it('takes URI, DB and TARGET_KIND from the page`s shell document, trimmed and otherwise unchanged, whatever the build env holds', async () => {
    stubBuildEnv();
    setShellDocument({
      connection: {
        uri: '  WSS://LocalHost:4443/Stdb/ ',
        db: '\tDoc_Realm-7  ',
        kind: 'local',
      },
    });
    const c = await loadConfig();
    expect(c.URI).toBe('WSS://LocalHost:4443/Stdb/');
    expect(c.DB).toBe('Doc_Realm-7');
    expect(c.TARGET_KIND).toBe('local');
  });

  it('takes WORLD_FINGERPRINT and DESKTOP_SHELL from the same shell document as URI, DB and TARGET_KIND [lpw-24.7]', async () => {
    setShellDocument({
      connection: {
        uri: 'wss://127.0.0.1:4443/',
        db: 'doc-realm',
        kind: 'local',
        fingerprint: 'Fp_9-xyz',
      },
      host: 'desktop',
    });
    const c = await loadConfig();
    expect([c.URI, c.DB, c.TARGET_KIND, c.WORLD_FINGERPRINT, c.DESKTOP_SHELL]).toEqual([
      'wss://127.0.0.1:4443/',
      'doc-realm',
      'local',
      'Fp_9-xyz',
      true,
    ]);

    // With no document: the development target, no fingerprint, not the desktop shell.
    delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
    const bare = await loadConfig();
    expect(bare.WORLD_FINGERPRINT).toBeUndefined();
    expect(bare.DESKTOP_SHELL).toBe(false);
  });

  it('resolves the development target when the page has no shell document, whatever the build env holds', async () => {
    stubBuildEnv();
    const c = await loadConfig();
    expect(c.URI).toBe('ws://127.0.0.1:3000');
    expect(c.DB).toBe('monster-realm');
    expect(c.TARGET_KIND).toBe('test');
  });

  it('resolves DEV_LOG_LEVEL from the run env through resolveDevLogLevel', async () => {
    const c = await loadConfig();
    const level = resolveDevLogLevel(
      import.meta.env.VITE_MR_DEVLOG as string | undefined,
      import.meta.env.DEV,
      () => {},
    );
    expect(c.DEV_LOG_LEVEL).toBe(level);
  });

  it('builds the send and fate loggers when VITE_MR_DEVLOG names a level and leaves them off otherwise', async () => {
    vi.stubEnv('VITE_MR_DEVLOG', 'off');
    const off = await loadConfig();
    expect(off.DEV_LOG_LEVEL).toBe('off');
    expect(off.sendLogger).toBeUndefined();
    expect(off.fateLogger).toBeUndefined();

    vi.stubEnv('VITE_MR_DEVLOG', 'send');
    const on = await loadConfig();
    expect(on.DEV_LOG_LEVEL).toBe('send');
    expect(typeof on.sendLogger).toBe('function');
    expect(typeof on.fateLogger).toBe('function');
  });

  it('marks WASM_READY_MS at the moment the module is imported', async () => {
    vi.resetModules();
    const before = performance.now();
    const c = await import('./config');
    const after = performance.now();
    expect(Number.isFinite(c.WASM_READY_MS)).toBe(true);
    expect(c.WASM_READY_MS).toBeGreaterThanOrEqual(before);
    expect(c.WASM_READY_MS).toBeLessThanOrEqual(after);
  });
});

describe('the cadence sender`s timing constants', () => {
  it('TURN_MS is 150 and TOO_EARLY_MS 550, both read from the wasm exports [wr261204-x2.1]', async () => {
    const c = await loadConfig();
    expect(c.TURN_MS).toBe(150);
    expect(c.TURN_MS).toBe(turn_ms());
    expect(c.TOO_EARLY_MS).toBe(550);
    expect(c.TOO_EARLY_MS).toBe(too_early_ms());
  });

  it('EFFECT_SEND_LEAD_MS is 100 [wr261204-x2.1]', async () => {
    const c = await loadConfig();
    expect(c.EFFECT_SEND_LEAD_MS).toBe(100);
  });
});

describe('shell config import', () => {
  it('registers no listeners and leaves the document untouched', async () => {
    vi.resetModules();
    // Sentinels no import could produce, so a write of any plausible value shows as a change.
    document.documentElement.lang = 'zz-sentinel';
    document.documentElement.dir = 'rtl';
    document.body.innerHTML = '<p id="sentinel">x</p>';
    document.head.innerHTML = '<meta name="sentinel" content="x">';
    const onWindow = vi.spyOn(window, 'addEventListener');
    const onDocument = vi.spyOn(document, 'addEventListener');
    const head = document.head.innerHTML;
    try {
      await import('./config');
      expect(onWindow).not.toHaveBeenCalled();
      expect(onDocument).not.toHaveBeenCalled();
      expect(document.documentElement.lang).toBe('zz-sentinel');
      expect(document.documentElement.dir).toBe('rtl');
      expect(document.body.innerHTML).toBe('<p id="sentinel">x</p>');
      expect(document.head.innerHTML).toBe(head);
    } finally {
      document.documentElement.lang = '';
      document.documentElement.dir = '';
      document.body.innerHTML = '';
      document.head.innerHTML = '';
    }
  });
});

describe('shell config with a document only on Object.prototype', () => {
  const VALID = { connection: { uri: 'wss://inherited.example/', db: 'inherited-realm' } };
  const protoHost = Object.prototype as unknown as Record<string, unknown>;

  it('a production import rejects as if no document were set, naming the page global', async () => {
    vi.stubEnv('DEV', false);
    protoHost[SHELL_CONFIG_GLOBAL] = VALID;
    try {
      vi.resetModules();
      await expect(import('./config')).rejects.toThrow(/^shell document: __MR_SHELL_CONFIG__ /);
    } finally {
      delete protoHost[SHELL_CONFIG_GLOBAL];
    }
  });

  it('a development import resolves the development target, not the inherited document', async () => {
    protoHost[SHELL_CONFIG_GLOBAL] = VALID;
    try {
      const c = await loadConfig();
      expect(c.URI).toBe('ws://127.0.0.1:3000');
      expect(c.DB).toBe('monster-realm');
      expect(c.TARGET_KIND).toBe('test');
    } finally {
      delete protoHost[SHELL_CONFIG_GLOBAL];
    }
  });
});

describe('shell config in a production build', () => {
  it('throws at import when the page has no shell document, naming the page global', async () => {
    vi.stubEnv('DEV', false);
    stubBuildEnv();
    vi.resetModules();
    await expect(import('./config')).rejects.toThrow(/^shell document: __MR_SHELL_CONFIG__ /);
  });

  it.each([
    'monster-realm',
    'Monster-REALM',
  ])('throws at import when the shell document names the dev database as %j, naming connection.db', async (db) => {
    vi.stubEnv('DEV', false);
    stubBuildEnv();
    setShellDocument({ connection: { uri: 'wss://play.example/', db } });
    vi.resetModules();
    await expect(import('./config')).rejects.toThrow(/^shell document: connection\.db /);
  });

  it('imports and exposes the shell document`s target, private when it names no kind', async () => {
    vi.stubEnv('DEV', false);
    stubBuildEnv();
    setShellDocument({
      connection: { uri: 'wss://play.example/stdb/', db: 'monster-realm-playtest' },
    });
    const c = await loadConfig();
    expect(c.URI).toBe('wss://play.example/stdb/');
    expect(c.DB).toBe('monster-realm-playtest');
    expect(c.TARGET_KIND).toBe('private');
  });
});

describe('shell config sign-in constants', () => {
  const ISSUER = 'https://auth.example/realms/monster-realm/';
  type Kind = 'official' | 'test' | 'local' | 'private' | 'no document';
  type Issuer = 'issuer' | 'unset' | 'empty';
  type Expected = {
    operatedByUs: boolean;
    oidcIssuer: string;
    signInMode: 'oidc' | 'off';
    accountRequired: boolean;
  };
  const OFF_OURS: Expected = {
    operatedByUs: true,
    oidcIssuer: '',
    signInMode: 'off',
    accountRequired: false,
  };
  const OFF_NOT_OURS: Expected = {
    operatedByUs: false,
    oidcIssuer: '',
    signInMode: 'off',
    accountRequired: false,
  };
  const CASES: ReadonlyArray<[Kind, Issuer, 'official' | 'test' | 'local' | 'private', Expected]> =
    [
      [
        'official',
        'issuer',
        'official',
        { operatedByUs: true, oidcIssuer: ISSUER, signInMode: 'oidc', accountRequired: true },
      ],
      [
        'test',
        'issuer',
        'test',
        { operatedByUs: true, oidcIssuer: ISSUER, signInMode: 'oidc', accountRequired: false },
      ],
      [
        'no document',
        'issuer',
        'test',
        { operatedByUs: true, oidcIssuer: ISSUER, signInMode: 'oidc', accountRequired: false },
      ],
      ['local', 'issuer', 'local', OFF_NOT_OURS],
      ['private', 'issuer', 'private', OFF_NOT_OURS],
      ['official', 'unset', 'official', OFF_OURS],
      ['official', 'empty', 'official', OFF_OURS],
      ['test', 'unset', 'test', OFF_OURS],
      ['test', 'empty', 'test', OFF_OURS],
      ['no document', 'unset', 'test', OFF_OURS],
      ['local', 'unset', 'local', OFF_NOT_OURS],
      ['private', 'unset', 'private', OFF_NOT_OURS],
    ];

  // Each target kind and build issuer resolves the four sign-in constants to fixed values.
  it.each(
    CASES,
  )('a %s target with the build issuer %s resolves the sign-in constants', async (kind, issuer, resolvedKind, want) => {
    if (kind !== 'no document') {
      const uri = kind === 'local' ? 'wss://127.0.0.1:4443/' : 'wss://doc-host.example/';
      setShellDocument({ connection: { uri, db: 'doc-realm', kind } });
    }
    if (issuer === 'issuer') {
      vi.stubEnv('VITE_MR_OIDC_ISSUER', ISSUER);
    } else if (issuer === 'empty') {
      vi.stubEnv('VITE_MR_OIDC_ISSUER', '');
      expect(import.meta.env.VITE_MR_OIDC_ISSUER, 'the issuer is set and empty').toBe('');
    } else {
      expect(import.meta.env.VITE_MR_OIDC_ISSUER, 'the issuer is unset').toBeUndefined();
    }
    const c = await loadConfig();
    expect(c.TARGET_KIND).toBe(resolvedKind);
    expect({
      operatedByUs: c.OPERATED_BY_US,
      oidcIssuer: c.OIDC_ISSUER,
      signInMode: c.SIGN_IN_MODE,
      accountRequired: c.ACCOUNT_REQUIRED,
    }).toEqual(want);
  });
});

describe('shell config: the account the desktop shell signs in', () => {
  const ISSUER = 'https://auth.example/realms/monster-realm/';
  const accountToken = (): unknown => ({ kind: 'none' });
  type Kind = 'official' | 'test' | 'local' | 'private';

  /** Import the config of a `kind` page over `bridge`, in the desktop shell unless `browser`. */
  const load = (
    kind: Kind,
    at: { readonly issuer: string; readonly bridge?: unknown; readonly browser?: boolean },
  ) => {
    const uri = kind === 'local' ? 'wss://127.0.0.1:4443/' : 'wss://doc-host.example/';
    const connection = { uri, db: 'doc-realm', kind };
    setShellDocument(at.browser === true ? { connection } : { connection, host: 'desktop' });
    if (at.bridge !== undefined) {
      (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = at.bridge;
    }
    vi.stubEnv('VITE_MR_OIDC_ISSUER', at.issuer);
    return loadConfig();
  };

  it.each([
    ['with an issuer', ISSUER],
    ['without an issuer', ''],
  ])('[acs-12.1] an official desktop page built %s signs in through the bridge`s accountToken and requires an account', async (_label, issuer) => {
    const c = await load('official', { issuer, bridge: { accountToken } });
    expect(c.SHELL_ACCOUNT).toBe(accountToken);
    expect(c.SIGN_IN_MODE).toBe('shell');
    expect(c.ACCOUNT_REQUIRED).toBe(true);
  });

  it.each([
    ['test', ISSUER, 'oidc'],
    ['test', '', 'off'],
    ['local', ISSUER, 'off'],
    ['private', ISSUER, 'off'],
  ] as const)('[acs-12.2] a desktop page of a %s server (issuer %j) takes no account from the shell and requires none', async (kind, issuer, mode) => {
    const c = await load(kind, { issuer, bridge: { accountToken } });
    expect(c.SHELL_ACCOUNT).toBeUndefined();
    expect(c.SIGN_IN_MODE).toBe(mode);
    expect(c.ACCOUNT_REQUIRED).toBe(false);
  });

  it.each([
    ['with an issuer', ISSUER, 'oidc', true],
    ['without an issuer', '', 'off', false],
  ] as const)('[acs-12.2] an official browser page built %s ignores a bridge and signs in as before', async (_label, issuer, mode, required) => {
    const c = await load('official', { issuer, bridge: { accountToken }, browser: true });
    expect(c.SHELL_ACCOUNT).toBeUndefined();
    expect(c.SIGN_IN_MODE).toBe(mode);
    expect(c.ACCOUNT_REQUIRED).toBe(required);
  });

  it.each<[string, unknown]>([
    ['no bridge', undefined],
    ['a bridge without the verb', { openExternal: () => undefined }],
    ['a verb that is not a function', { accountToken: 'aaa.bbb.ccc' }],
  ])('[acs-12.2] an official desktop page with %s and no issuer cannot sign in and still requires an account', async (_label, bridge) => {
    const c = await load('official', { issuer: '', bridge });
    expect(c.SHELL_ACCOUNT).toBeUndefined();
    expect(c.SIGN_IN_MODE).toBe('off');
    expect(c.ACCOUNT_REQUIRED).toBe(true);
  });

  it('[acs-12.2] an official desktop page with no verb and an issuer keeps the oidc mode and requires an account', async () => {
    const c = await load('official', { issuer: ISSUER });
    expect(c.SHELL_ACCOUNT).toBeUndefined();
    expect(c.SIGN_IN_MODE).toBe('oidc');
    expect(c.ACCOUNT_REQUIRED).toBe(true);
  });
});

describe('shell config: the player`s telemetry setting', () => {
  const LOCAL = { uri: 'wss://127.0.0.1:4443/', db: 'doc-realm', kind: 'local' };
  const REMOTE = { uri: 'wss://doc-host.example/', db: 'doc-realm' };

  it.each([
    ['a local document with telemetry on', { ...LOCAL, telemetry: 'on' }, true],
    ['a local document without telemetry', LOCAL, false],
    ['an official document', { ...REMOTE, kind: 'official' }, false],
    ['a private document', { ...REMOTE, kind: 'private' }, false],
  ])('[lpw-16.1] %s sets TELEMETRY_OPTED_IN to its setting', async (_label, connection, want) => {
    setShellDocument({ connection });
    const c = await loadConfig();
    expect(c.TELEMETRY_OPTED_IN).toBe(want);
  });

  it('[lpw-16.1] a page with no shell document is not opted in', async () => {
    const c = await loadConfig();
    expect(c.TELEMETRY_OPTED_IN).toBe(false);
  });

  it.each([
    ['a private document with telemetry on', { ...REMOTE, kind: 'private', telemetry: 'on' }],
    ['an official document with telemetry on', { ...REMOTE, kind: 'official', telemetry: 'on' }],
  ])('[lpw-16.2] a production import rejects for %s, naming connection.telemetry', async (_label, connection) => {
    vi.stubEnv('DEV', false);
    setShellDocument({ connection });
    await expect(loadConfig()).rejects.toThrow(/^shell document: connection\.telemetry /);
  });

  it('[lpw-16.2] a production import rejects for a local document on a remote host, naming connection.kind', async () => {
    vi.stubEnv('DEV', false);
    setShellDocument({ connection: { ...REMOTE, kind: 'local' } });
    await expect(loadConfig()).rejects.toThrow(/^shell document: connection\.kind .*loopback/);
  });
});

describe('the removed movement flags', () => {
  // The module exports no sender or playback flag, resolver or queue cap.
  it.each([
    'MOVE_SENDER',
    'resolveMoveSender',
    'REMOTE_PLAYBACK',
    'resolveRemotePlayback',
    'QUEUE_CAP',
  ])('shell/config exports no %s [wr261204-z.3]', async (name) => {
    const c = await loadConfig();
    expect(Object.keys(c)).toContain('STEP_MS');
    expect(Object.keys(c)).not.toContain(name);
  });
});
