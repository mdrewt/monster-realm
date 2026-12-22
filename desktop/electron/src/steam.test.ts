// initSteam: the Steam binding loads only for a well-formed app id, and any failure leaves the
// shell running without the overlay.
import { describe, expect, it, vi } from 'vitest';
import { initSteam, type SteamBinding } from './steam';

function rig(faults: { load?: boolean; init?: boolean } = {}) {
  const calls: string[] = [];
  const binding: SteamBinding = {
    init(appId: number): unknown {
      calls.push(`init:${appId}`);
      if (faults.init === true) throw new Error('steam not running (test)');
      return {};
    },
    electronEnableSteamOverlay(): void {
      calls.push('overlay');
    },
  };
  const load = vi.fn((): SteamBinding => {
    calls.push('load');
    if (faults.load === true) throw new Error('binding missing (test)');
    return binding;
  });
  return { calls, load };
}

describe('initSteam', () => {
  it('loads, initialises with the app id, then enables the overlay', () => {
    const r = rig();
    expect(initSteam({ appIdText: '480', load: r.load })).toBe(true);
    expect(r.calls).toEqual(['load', 'init:480', 'overlay']);
  });

  it('trims the app id text', () => {
    const r = rig();
    expect(initSteam({ appIdText: ' 3141590\r\n', load: r.load })).toBe(true);
    expect(r.calls).toEqual(['load', 'init:3141590', 'overlay']);
  });

  it('accepts a ten-digit app id', () => {
    const r = rig();
    expect(initSteam({ appIdText: '1234567890', load: r.load })).toBe(true);
    expect(r.calls).toEqual(['load', 'init:1234567890', 'overlay']);
  });

  it.each([
    undefined,
    '',
    '   ',
    'abc',
    '48o',
    '-1',
    '4.8',
    '1e3',
    '0x1E0',
    '12345678901',
    '4 80',
  ])('answers false and loads nothing for the app id text %j', (appIdText) => {
    const r = rig();
    expect(initSteam({ appIdText, load: r.load })).toBe(false);
    expect(r.load).not.toHaveBeenCalled();
  });

  it('answers false when the binding fails to load', () => {
    const r = rig({ load: true });
    expect(initSteam({ appIdText: '480', load: r.load })).toBe(false);
    expect(r.calls).toEqual(['load']);
  });

  it('answers false and enables no overlay when init throws', () => {
    const r = rig({ init: true });
    expect(initSteam({ appIdText: '480', load: r.load })).toBe(false);
    expect(r.calls).toEqual(['load', 'init:480']);
  });
});
