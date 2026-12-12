// render/config — the remote watcher flag. Each test imports the module fresh (after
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
    'off',
  ] as const)('the value %j resolves to off in dev and production and warns nothing', async (raw) => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(resolveRemoteWatcher(raw, true, warn), 'dev').toBe('off');
    expect(resolveRemoteWatcher(raw, false, warn), 'production').toBe('off');
    expect(warn).not.toHaveBeenCalled();
  });

  it('the value on resolves to on in dev and production and warns nothing', async () => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(resolveRemoteWatcher('on', true, warn), 'dev').toBe('on');
    expect(resolveRemoteWatcher('on', false, warn), 'production').toBe('on');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    'On',
    'OFF',
    'true',
    '1',
    ' on',
    'clock',
  ])('a dev build throws on %j and warns nothing', async (raw) => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(() => resolveRemoteWatcher(raw, true, warn)).toThrow(Error);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    'On',
    'OFF',
    'true',
    '1',
    ' on',
    'clock',
  ])('a production build warns once on %j and reads it as off', async (raw) => {
    const { resolveRemoteWatcher } = await loadConfig();
    const warn = vi.fn<(msg: string) => void>();
    expect(resolveRemoteWatcher(raw, false, warn)).toBe('off');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('REMOTE_WATCHER is off with the variable unset', async () => {
    expect(import.meta.env.VITE_MR_REMOTE_WATCHER, 'the variable is unset').toBeUndefined();
    const { REMOTE_WATCHER } = await loadConfig();
    expect(REMOTE_WATCHER).toBe('off');
  });

  it('REMOTE_WATCHER is on with VITE_MR_REMOTE_WATCHER=on', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const { REMOTE_WATCHER } = await loadConfig();
    expect(REMOTE_WATCHER).toBe('on');
  });
});
