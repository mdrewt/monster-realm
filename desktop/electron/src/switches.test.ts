// The Chromium switches the shell sets before the app is ready, per platform.
import { describe, expect, it } from 'vitest';
import { chromiumSwitches } from './switches';

const PLATFORMS = ['win32', 'linux', 'darwin'] as const;

function names(platform: string): string[] {
  return chromiumSwitches(platform).map((s) => s[0]);
}

function hasSwitch(platform: string, wanted: readonly string[]): boolean {
  return chromiumSwitches(platform).some(
    (s) => s.length === wanted.length && s.every((part, i) => part === wanted[i]),
  );
}

describe('chromiumSwitches', () => {
  it.each(PLATFORMS)('[lpw-11.1] %s gets in-process-gpu and disable-direct-composition', (p) => {
    expect(hasSwitch(p, ['in-process-gpu'])).toBe(true);
    expect(hasSwitch(p, ['disable-direct-composition'])).toBe(true);
  });

  it.each(PLATFORMS)('[lpw-11.1] %s gets no use-angle switch', (p) => {
    expect(names(p).filter((n) => n.startsWith('use-angle'))).toEqual([]);
  });

  it('[lpw-11.1] linux also runs Chromium on X11 through ozone-platform', () => {
    expect(hasSwitch('linux', ['ozone-platform', 'x11'])).toBe(true);
  });

  it.each(['win32', 'darwin'])('[lpw-11.1] %s gets no ozone-platform switch', (p) => {
    expect(names(p)).not.toContain('ozone-platform');
  });
});
