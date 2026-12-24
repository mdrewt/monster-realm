// render/config — the watcher's flat buffer and the module's export list. Each test imports the
// module fresh (after resetModules) so a module-scope constant is the one its own import computed.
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

describe('the flat buffer', () => {
  it('INTERP_FLAT_BUFFER_MS is 80 [wr261204-y14.1]', async () => {
    // The watcher's default buffer.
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
