// render/config — the remote watcher flag and the flat buffer. Each test imports the module fresh (after
// resetModules) so a module-scope constant is the one its own import computed.
import { afterEach, describe, expect, it, vi } from 'vitest';

const loadConfig = async () => {
  vi.resetModules();
  return import('./config');
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('remote watcher flag', () => {
  it.each([
    undefined,
    '',
  ] as const)('the value %j resolves to on (the default) in dev and production and warns nothing [wr261204-y8.1]', async (raw) => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(resolveRemoteWatcher(raw, true, warn), 'dev').toBe('on');
    expect(resolveRemoteWatcher(raw, false, warn), 'production').toBe('on');
    expect(warn).not.toHaveBeenCalled();
  });

  it('the value on resolves to on in dev and production and warns nothing', async () => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(resolveRemoteWatcher('on', true, warn), 'dev').toBe('on');
    expect(resolveRemoteWatcher('on', false, warn), 'production').toBe('on');
    expect(warn).not.toHaveBeenCalled();
  });

  it('the value off resolves to off in dev and production and warns nothing [wr261204-y8.1]', async () => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(resolveRemoteWatcher('off', true, warn), 'dev').toBe('off');
    expect(resolveRemoteWatcher('off', false, warn), 'production').toBe('off');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    'On',
    'OFF',
    'true',
    '1',
    ' on',
    'clock',
  ])('a dev build throws on %j, naming the variable, and warns nothing', async (raw) => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(() => resolveRemoteWatcher(raw, true, warn)).toThrow(/VITE_MR_REMOTE_WATCHER/);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    'On',
    'OFF',
    'true',
    '1',
    ' on',
    'clock',
  ])('a production build warns once on %j with the dev error and reads it as on (the default) [wr261204-y8.1]', async (raw) => {
    const { resolveRemoteWatcher } = await loadConfig();
    let devMessage = '';
    try {
      resolveRemoteWatcher(raw, true, () => {});
    } catch (e) {
      devMessage = (e as Error).message;
    }
    expect(devMessage, 'the dev build names the variable').toMatch(/VITE_MR_REMOTE_WATCHER/);
    const warn = vi.fn<(msg: string) => void>();
    expect(resolveRemoteWatcher(raw, false, warn)).toBe('on');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(devMessage);
  });

  it('REMOTE_WATCHER is on with the variable unset [wr261204-y8.1]', async () => {
    expect(import.meta.env.VITE_MR_REMOTE_WATCHER, 'the variable is unset').toBeUndefined();
    const { REMOTE_WATCHER } = await loadConfig();
    expect(REMOTE_WATCHER).toBe('on');
  });

  it('REMOTE_WATCHER is on with VITE_MR_REMOTE_WATCHER=on', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const { REMOTE_WATCHER } = await loadConfig();
    expect(REMOTE_WATCHER).toBe('on');
  });

  it('REMOTE_WATCHER is off with VITE_MR_REMOTE_WATCHER=off [wr261204-y8.1]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
    const { REMOTE_WATCHER } = await loadConfig();
    expect(REMOTE_WATCHER).toBe('off');
  });
});

describe('the flat buffer', () => {
  it('INTERP_FLAT_BUFFER_MS is 80 [wr261204-y14.1]', async () => {
    // The one buffer both renderers read: the watcher's default and the adaptive delay's.
    const { INTERP_FLAT_BUFFER_MS } = await loadConfig();
    expect(INTERP_FLAT_BUFFER_MS).toBe(80);
  });
});

describe('the removed watcher flag', () => {
  // The module exports no watcher flag or its resolver.
  it.each([
    'REMOTE_WATCHER',
    'resolveRemoteWatcher',
  ])('render/config exports no %s [wr261204-z.3]', async (name) => {
    const c = await loadConfig();
    expect(Object.keys(c)).toContain('TILE_PX');
    expect(Object.keys(c)).not.toContain(name);
  });
});
