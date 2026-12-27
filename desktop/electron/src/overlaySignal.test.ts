// The overlay's one state in the main process: every joined window is told every report, and a
// window whose page loads is told the state only when it differs from the one it joined at.
import { describe, expect, it, vi } from 'vitest';
import { createOverlaySignal } from './overlaySignal';

const boom = (): never => {
  throw new Error('window destroyed (test)');
};

describe('overlay signal: reports', () => {
  it('is closed before any report, then what the last report said [sws-6.1]', () => {
    const signal = createOverlaySignal();
    expect(signal.open()).toBe(false);
    signal.report(true);
    expect(signal.open()).toBe(true);
    signal.report(false);
    expect(signal.open()).toBe(false);
  });

  it('tells every joined window each report, in the order they joined [sws-6.1]', () => {
    const signal = createOverlaySignal();
    const told: string[] = [];
    signal.join((open) => told.push(`first ${open}`));
    signal.join((open) => told.push(`second ${open}`));
    signal.report(true);
    signal.report(false);
    expect(told).toEqual(['first true', 'second true', 'first false', 'second false']);
  });

  it('tells a report that repeats the state [sws-6.1]', () => {
    const signal = createOverlaySignal();
    const tell = vi.fn();
    signal.join(tell);
    signal.report(true);
    signal.report(true);
    expect(tell.mock.calls).toEqual([[true], [true]]);
  });

  it('passes over a window that cannot be told and tells the ones after it [sws-6.1]', () => {
    const signal = createOverlaySignal();
    const tell = vi.fn();
    signal.join(boom);
    signal.join(tell);
    expect(() => signal.report(true)).not.toThrow();
    expect(tell.mock.calls).toEqual([[true]]);
    expect(signal.open()).toBe(true);
  });

  it('reports when called without its object [sws-6.1]', () => {
    const signal = createOverlaySignal();
    const tell = vi.fn();
    signal.join(tell);
    const { report } = signal;
    report(true);
    expect(signal.open()).toBe(true);
    expect(tell.mock.calls).toEqual([[true]]);
  });

  it('tells a window that left nothing more, and still tells the others [sws-6.1]', () => {
    const signal = createOverlaySignal();
    const gone = vi.fn();
    const stays = vi.fn();
    const seat = signal.join(gone);
    signal.join(stays);
    seat.leave();
    signal.report(true);
    expect(gone).not.toHaveBeenCalled();
    expect(stays.mock.calls).toEqual([[true]]);
  });
});

describe('overlay signal: a window opens', () => {
  it.each([true, false])('joining at the state %s tells nothing [sws-6.5]', (open) => {
    const signal = createOverlaySignal();
    signal.report(open);
    const tell = vi.fn();
    signal.join(tell);
    expect(tell).not.toHaveBeenCalled();
  });

  it.each([
    { joined: false, now: true },
    { joined: true, now: false },
  ])('a page that loads at $now in a window joined at $joined is told $now, at every load [sws-6.5]', ({
    joined,
    now,
  }) => {
    const signal = createOverlaySignal();
    signal.report(joined);
    const tell = vi.fn();
    const seat = signal.join(tell);
    signal.report(now);
    tell.mockClear();
    seat.loaded();
    expect(tell.mock.calls).toEqual([[now]]);
    seat.loaded();
    expect(tell.mock.calls).toEqual([[now], [now]]);
  });

  it.each([
    true,
    false,
  ])('a page that loads at the state %s its window joined at is told nothing [sws-6.5]', (state) => {
    const signal = createOverlaySignal();
    signal.report(state);
    const tell = vi.fn();
    const seat = signal.join(tell);
    seat.loaded();
    signal.report(!state);
    signal.report(state);
    tell.mockClear();
    seat.loaded();
    expect(tell).not.toHaveBeenCalled();
  });

  it('a load asks for the state of that moment [sws-6.5]', () => {
    const signal = createOverlaySignal();
    const tell = vi.fn();
    const seat = signal.join(tell);
    seat.loaded();
    expect(tell).not.toHaveBeenCalled();
    signal.report(true);
    tell.mockClear();
    seat.loaded();
    expect(tell.mock.calls).toEqual([[true]]);
  });

  it('a load of a window that left tells nothing [sws-6.5]', () => {
    const signal = createOverlaySignal();
    const tell = vi.fn();
    const seat = signal.join(tell);
    signal.report(true);
    tell.mockClear();
    seat.leave();
    seat.loaded();
    expect(tell).not.toHaveBeenCalled();
  });

  it('a load of a window that cannot be told does not throw [sws-6.5]', () => {
    const signal = createOverlaySignal();
    const tell = vi.fn(boom);
    const seat = signal.join(tell);
    signal.report(true);
    tell.mockClear();
    expect(() => seat.loaded()).not.toThrow();
    expect(tell).toHaveBeenCalledTimes(1);
  });
});
