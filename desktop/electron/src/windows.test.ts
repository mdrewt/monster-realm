// Window options and the contents/session hardening, against fakes that record what is registered.
import { describe, expect, it, vi } from 'vitest';
import {
  bringForward,
  type ForwardWindow,
  fromBigPicture,
  gameWindowOptions,
  type HardenableContents,
  type HardenableSession,
  hardenContents,
  hardenSession,
  launcherWindowOptions,
  OVERLAY_OPEN_ARG,
  onScreen,
  SETTINGS_ARG,
  SHELL_DOC_ARG,
} from './windows';

const PRELOAD = '/opt/mr/resources/preload.cjs';
const DOC = '{"connection":{"uri":"ws://h:1","db":"a b","kind":"private"},"host":"desktop"}';

const SECURE_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
  webviewTag: false,
  devTools: false,
};

type Listener = (...args: unknown[]) => void;

class FakeContents implements HardenableContents {
  readonly listeners = new Map<string, Listener[]>();
  openHandler: ((details: unknown) => { action: 'deny' }) | undefined;
  readonly ipPolicies: string[] = [];

  on(event: string, listener: Listener): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  setWindowOpenHandler(handler: (details: unknown) => { action: 'deny' }): void {
    this.openHandler = handler;
  }

  setWebRTCIPHandlingPolicy(policy: string): void {
    this.ipPolicies.push(policy);
  }

  /** Emit `event` to every listener; true when any of them called preventDefault. */
  emit(
    event: string,
    makeArgs: (e: { url: string; preventDefault(): void }) => unknown[],
    url = '',
  ) {
    const preventDefault = vi.fn();
    const e = { url, preventDefault };
    for (const listener of this.listeners.get(event) ?? []) listener(...makeArgs(e));
    return preventDefault.mock.calls.length > 0;
  }
}

function hardened(scheme = 'mr'): FakeContents {
  const contents = new FakeContents();
  hardenContents(contents, scheme);
  return contents;
}

const FOREIGN = [
  'https://example.com/',
  'http://127.0.0.1:3000/',
  'data:text/html,x',
  'file:///etc/passwd',
  'about:blank',
  'mr-shell://app/',
  'mr://appx/',
  'javascript:alert(1)',
];
const OWN = ['mr://app/', 'mr://app/index.html?x#y'];

describe('window options', () => {
  it('[lpw-11.1] the game window holds every secure web preference and the preload', () => {
    const options = gameWindowOptions(PRELOAD, DOC);
    expect(options.webPreferences).toMatchObject({ ...SECURE_PREFERENCES, preload: PRELOAD });
  });

  it('[lpw-11.1] the launcher window holds every secure web preference and the preload', () => {
    const options = launcherWindowOptions(PRELOAD);
    expect(options.webPreferences).toMatchObject({ ...SECURE_PREFERENCES, preload: PRELOAD });
  });

  it('[lpw-11.1] the game window passes the document as one encoded argument', () => {
    const options = gameWindowOptions(PRELOAD, DOC);
    const args = options.webPreferences.additionalArguments;
    expect(args).toEqual([SHELL_DOC_ARG + encodeURIComponent(DOC)]);
    expect((args as string[])[0]).not.toContain(' ');
  });

  it('[lpw-11.1] the document argument decodes back to the document', () => {
    const args = gameWindowOptions(PRELOAD, DOC).webPreferences.additionalArguments as string[];
    expect(SHELL_DOC_ARG).toBe('--mr-shell-doc=');
    expect(decodeURIComponent((args[0] ?? '').slice(SHELL_DOC_ARG.length))).toBe(DOC);
  });

  it('[lpw-11.1] the launcher window carries no document argument', () => {
    const args = launcherWindowOptions(PRELOAD).webPreferences.additionalArguments;
    const list = Array.isArray(args) ? (args as unknown[]) : [];
    expect(list.filter((a) => typeof a === 'string' && a.startsWith(SHELL_DOC_ARG))).toEqual([]);
  });

  it('[lpw-18.3] the game window of a pinned world lives in the partition it is given', () => {
    const partition = `persist:mr-pin-${'a1'.repeat(32)}`;
    const options = gameWindowOptions(PRELOAD, DOC, partition);
    expect(options.webPreferences.partition).toBe(partition);
    expect(options.webPreferences).toMatchObject({ ...SECURE_PREFERENCES, preload: PRELOAD });
  });

  it('[lpw-18.5] the game window of a world with no pin names no partition', () => {
    expect(gameWindowOptions(PRELOAD, DOC).webPreferences).not.toHaveProperty('partition');
  });

  it('[lpw-18.3] the launcher window names no partition', () => {
    expect(launcherWindowOptions(PRELOAD).webPreferences).not.toHaveProperty('partition');
  });

  it('a game window created while the overlay is open says so beside its document [sws-6.5]', () => {
    const args = gameWindowOptions(PRELOAD, DOC, undefined, true).webPreferences
      .additionalArguments as string[];
    expect(OVERLAY_OPEN_ARG).toBe('--mr-overlay-open');
    expect([...args].sort()).toEqual(
      [OVERLAY_OPEN_ARG, SHELL_DOC_ARG + encodeURIComponent(DOC)].sort(),
    );
  });

  it('a pinned world`s game window created while the overlay is open keeps its partition [sws-6.5]', () => {
    const { webPreferences } = gameWindowOptions(PRELOAD, DOC, 'persist:mr-pin-a1', true);
    expect(webPreferences.partition).toBe('persist:mr-pin-a1');
    expect(webPreferences.additionalArguments).toContain('--mr-overlay-open');
  });

  it('a game window created while the overlay is closed is handed its document alone [sws-6.5]', () => {
    const { webPreferences } = gameWindowOptions(PRELOAD, DOC, undefined, false);
    expect(webPreferences.additionalArguments).toEqual([SHELL_DOC_ARG + encodeURIComponent(DOC)]);
  });

  it('a launcher window created while the overlay is open says so, hardened as ever [sws-6.5]', () => {
    const { webPreferences } = launcherWindowOptions(PRELOAD, true);
    expect(webPreferences.additionalArguments).toEqual(['--mr-overlay-open']);
    expect(webPreferences).toMatchObject({ ...SECURE_PREFERENCES, preload: PRELOAD });
  });

  it('a launcher window created while the overlay is closed is handed no argument [sws-6.5]', () => {
    expect(launcherWindowOptions(PRELOAD, false)).toStrictEqual(launcherWindowOptions(PRELOAD));
    expect(launcherWindowOptions(PRELOAD).webPreferences).not.toHaveProperty('additionalArguments');
  });

  const settingsArguments = (options: ReturnType<typeof gameWindowOptions>): string[] =>
    ((options.webPreferences.additionalArguments ?? []) as string[]).filter((arg) =>
      arg.startsWith('--mr-settings='),
    );

  it.each([
    ['both records', { controls: '{"v":1, "a":"é %"}', display: '{"v":1,"textStep":"large"}' }],
    ['one record', { display: '{"v":1,"textStep":"large"}' }],
  ])('a game window is handed %s as one encoded argument [rb-196.1]', (_name, settings) => {
    expect(SETTINGS_ARG).toBe('--mr-settings=');
    const args = settingsArguments(gameWindowOptions(PRELOAD, DOC, undefined, false, settings));
    expect(args).toEqual([SETTINGS_ARG + encodeURIComponent(JSON.stringify(settings))]);
    expect(JSON.parse(decodeURIComponent((args[0] ?? '').slice(SETTINGS_ARG.length)))).toEqual(
      settings,
    );
  });

  it('a pinned world`s window holds the records beside its other arguments [rb-196.1]', () => {
    const settings = { display: '{"v":1,"textStep":"large"}' };
    const { webPreferences } = gameWindowOptions(PRELOAD, DOC, 'persist:mr-pin-a1', true, settings);
    expect(webPreferences).toMatchObject({ ...SECURE_PREFERENCES, partition: 'persist:mr-pin-a1' });
    expect([...(webPreferences.additionalArguments as string[])].sort()).toEqual(
      [
        OVERLAY_OPEN_ARG,
        SETTINGS_ARG + encodeURIComponent(JSON.stringify(settings)),
        SHELL_DOC_ARG + encodeURIComponent(DOC),
      ].sort(),
    );
  });

  it('a game window is handed no settings argument when no record is kept [rb-196.3]', () => {
    expect(SETTINGS_ARG).toBe('--mr-settings=');
    expect(gameWindowOptions(PRELOAD, DOC, undefined, false, {})).toStrictEqual(
      gameWindowOptions(PRELOAD, DOC),
    );
    expect(settingsArguments(gameWindowOptions(PRELOAD, DOC))).toEqual([]);
  });

  it('the launcher window is handed no settings argument [rb-196.4]', () => {
    expect(SETTINGS_ARG).toBe('--mr-settings=');
    expect(settingsArguments(launcherWindowOptions(PRELOAD, true))).toEqual([]);
  });
});

describe('the window under Big Picture', () => {
  const windows = [gameWindowOptions(PRELOAD, DOC), launcherWindowOptions(PRELOAD)];

  it.each(['SteamTenfoot', 'SteamGamepadUI'])('%s=1 makes either window full screen', (name) => {
    for (const options of windows) {
      expect(onScreen(options, { [name]: '1' })).toStrictEqual({ ...options, fullscreen: true });
    }
  });

  it.each([
    ['no Steam', {}],
    ['a desktop library start', { SteamClientLaunch: '1', SteamEnv: '1', SteamAppId: '480' }],
    ['the names with no 1', { SteamTenfoot: '0', SteamGamepadUI: '' }],
    ['a Steam Deck, which names itself in its desktop mode too', { SteamDeck: '1' }],
  ])('%s leaves either window as it was', (_name, env) => {
    // `toStrictEqual`: an explicit `fullscreen: false` would take macOS's full-screen button away.
    for (const options of windows) expect(onScreen(options, env)).toStrictEqual(options);
  });

  it.each([
    ['SteamTenfoot=1', { SteamTenfoot: '1' }, true],
    ['SteamGamepadUI=1', { SteamGamepadUI: '1' }, true],
    ['no Steam', {}, false],
    ['a desktop library start', { SteamClientLaunch: '1', SteamEnv: '1' }, false],
    ['the names with another value', { SteamTenfoot: '0', SteamGamepadUI: 'true' }, false],
    ['a Steam Deck in its desktop mode', { SteamDeck: '1' }, false],
  ])('a start with %s is told as one from Big Picture or not [rb-197.5]', (_name, env, expected) => {
    expect(fromBigPicture(env)).toBe(expected);
  });
});

describe('bringForward', () => {
  /** A window that records what is done to it. A destroyed one throws, as Electron's does. */
  function forwardWindow(state: {
    readonly destroyed?: boolean;
    readonly crashed?: boolean;
    readonly minimized?: boolean;
  }): { readonly win: ForwardWindow; readonly done: string[] } {
    const done: string[] = [];
    const alive = (): void => {
      if (state.destroyed === true) throw new TypeError('Object has been destroyed');
    };
    const win: ForwardWindow = {
      isDestroyed: () => state.destroyed === true,
      get webContents() {
        alive();
        return { isCrashed: () => state.crashed === true };
      },
      isMinimized: () => {
        alive();
        return state.minimized === true;
      },
      restore: () => {
        alive();
        done.push('restore');
      },
      focus: () => {
        alive();
        done.push('focus');
      },
    };
    return { win, done };
  }

  it.each([
    { label: 'an open window', state: {}, expected: ['focus'] },
    { label: 'a minimised window', state: { minimized: true }, expected: ['restore', 'focus'] },
    {
      label: 'a window whose page crashed',
      state: { crashed: true, minimized: true },
      expected: [],
    },
    { label: 'a destroyed window', state: { destroyed: true }, expected: [] },
  ])('does $expected to $label [rb-197.1] [rb-197.3]', ({ state, expected }) => {
    const { win, done } = forwardWindow(state);
    bringForward(win);
    expect(done).toEqual(expected);
  });

  it('does nothing when there is no window [rb-197.4]', () => {
    expect(() => bringForward(undefined)).not.toThrow();
  });
});

describe('hardenContents', () => {
  it.each(FOREIGN)('[lpw-11.2] prevents will-navigate to %s', (url) => {
    expect(hardened().emit('will-navigate', (e) => [e, url], url)).toBe(true);
  });

  it.each(FOREIGN)('[lpw-11.2] prevents will-redirect to %s', (url) => {
    expect(hardened().emit('will-redirect', (e) => [e, url], url)).toBe(true);
  });

  it.each(FOREIGN)('[lpw-11.2] prevents will-frame-navigate to %s', (url) => {
    expect(hardened().emit('will-frame-navigate', (e) => [e], url)).toBe(true);
  });

  it.each(OWN)('[lpw-11.2] lets every navigation event through to the own %s', (url) => {
    const contents = hardened();
    expect(contents.emit('will-navigate', (e) => [e, url], url)).toBe(false);
    expect(contents.emit('will-redirect', (e) => [e, url], url)).toBe(false);
    expect(contents.emit('will-frame-navigate', (e) => [e], url)).toBe(false);
  });

  it('[lpw-11.2] judges navigation against the scheme it was given', () => {
    const contents = hardened('mr-shell');
    expect(contents.emit('will-navigate', (e) => [e, 'mr-shell://app/'], 'mr-shell://app/')).toBe(
      false,
    );
    expect(contents.emit('will-navigate', (e) => [e, 'mr://app/'], 'mr://app/')).toBe(true);
  });

  it.each([
    'https://example.com/',
    'mr://app/',
  ])('[lpw-11.2] prevents attaching a webview at %s', (src) => {
    const prevented = hardened().emit('will-attach-webview', (e) => [e, {}, { src }], src);
    expect(prevented).toBe(true);
  });

  it('[lpw-11.2] lets the window close past a beforeunload handler', () => {
    expect(hardened().emit('will-prevent-unload', (e) => [e])).toBe(true);
  });

  it.each([
    { url: 'https://example.com/' },
    { url: 'mr://app/index.html' },
    { url: 'about:blank' },
  ])('[lpw-11.2] denies window.open of $url', (details) => {
    const contents = hardened();
    expect(contents.openHandler?.(details)).toEqual({ action: 'deny' });
  });

  it('[lpw-11.2] stops WebRTC from leaking non-proxied UDP addresses', () => {
    expect(hardened().ipPolicies).toEqual(['disable_non_proxied_udp']);
  });
});

class FakeSession implements HardenableSession {
  requestHandler:
    | ((contents: unknown, permission: string, callback: (granted: boolean) => void) => void)
    | undefined;
  checkHandler: ((...args: unknown[]) => boolean) | undefined;
  deviceHandler: ((...args: unknown[]) => boolean) | undefined;
  readonly downloadListeners: ((event: { preventDefault(): void }) => void)[] = [];

  setPermissionRequestHandler(
    handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void,
  ): void {
    this.requestHandler = handler;
  }

  setPermissionCheckHandler(handler: (...args: unknown[]) => boolean): void {
    this.checkHandler = handler;
  }

  setDevicePermissionHandler(handler: (...args: unknown[]) => boolean): void {
    this.deviceHandler = handler;
  }

  on(_event: 'will-download', listener: (event: { preventDefault(): void }) => void): unknown {
    this.downloadListeners.push(listener);
    return this;
  }
}

function hardenedSession(): FakeSession {
  const session = new FakeSession();
  hardenSession(session);
  return session;
}

const PERMISSIONS = [
  'media',
  'notifications',
  'geolocation',
  'clipboard-read',
  'fullscreen',
  'pointerLock',
  'openExternal',
  'hid',
  'unknown-future-permission',
];

describe('hardenSession', () => {
  it.each(PERMISSIONS)('[lpw-11.2] refuses a request for %s', (permission) => {
    const session = hardenedSession();
    const answers: boolean[] = [];
    session.requestHandler?.({}, permission, (granted) => {
      answers.push(granted);
    });
    expect(answers).toEqual([false]);
  });

  it.each(PERMISSIONS)('[lpw-11.2] answers a check for %s with false', (permission) => {
    const session = hardenedSession();
    expect(session.checkHandler?.({}, permission, 'mr://app', {})).toBe(false);
  });

  it('[lpw-11.2] refuses every device', () => {
    const session = hardenedSession();
    expect(session.deviceHandler?.({ deviceType: 'hid', origin: 'mr://app', device: {} })).toBe(
      false,
    );
    expect(session.deviceHandler?.({ deviceType: 'usb', origin: 'mr://app', device: {} })).toBe(
      false,
    );
  });

  it('[lpw-11.2] prevents every download', () => {
    const session = hardenedSession();
    const preventDefault = vi.fn();
    for (const listener of session.downloadListeners) listener({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  });
});
