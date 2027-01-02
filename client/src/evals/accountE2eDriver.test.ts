// The account-e2e eval's driver plumbing: how the orchestration tracks the spawned driver
// process, how it waits for one NDJSON milestone (and what its error says when it gives up),
// the S9 wild-encounter walk direction, and the verdict on a token minted for another audience.

import { EventEmitter } from 'node:events';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- evals/*.mjs ship no type declarations; local types are given below.
import * as accountE2e from '../../../evals/account-e2e.eval.mjs';
import { loadWasmPkg } from '../../test-util/wasmPkg';
import type { RawTileMap } from '../render/map';

interface DriverEnd {
  readonly code: number | null;
  readonly signal: string | null;
}

interface DriverView {
  out(): string;
  errTail(): string;
  ended(): DriverEnd | null;
}

interface Tracked extends DriverView {
  readonly whenEnded: Promise<DriverEnd>;
}

interface WaitOpts {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

interface FakeChild extends EventEmitter {
  readonly stdout: EventEmitter;
  readonly stderr: EventEmitter;
}

type WaitFn = (driver: DriverView, name: string, ms: number, opts?: WaitOpts) => Promise<unknown>;
type TrackFn = (child: FakeChild, graceMs?: number) => Tracked;
type ShuttleFn = (n: number) => string;
type AudienceFn = (input: unknown) => { ok: boolean; reason: string; detail: string };

const waitDriverEvent = accountE2e.waitDriverEvent as WaitFn;
const trackDriver = accountE2e.trackDriver as TrackFn;
const s9ShuttleDir = accountE2e.s9ShuttleDir as ShuttleFn;
const checkAudienceRefusals = accountE2e.checkAudienceRefusals as AudienceFn;

const NOISE = 'INFO Connecting to SpacetimeDB WS...';
const A_OK = '{"step":"S9-a","ok":true,"data":{"n":1}}';
const B_BAD = '{"step":"S9-b","ok":false,"data":{"why":"x"}}';
const END_1: DriverEnd = { code: 1, signal: null };

/** A wait options pair that fails the test if the wait ever sleeps. */
const NO_SLEEP: WaitOpts = {
  now: () => 5_000_000,
  sleep: (ms) => Promise.reject(new Error(`unexpected sleep(${ms})`)),
};

function driverOf(out: string, errTail: string, end: DriverEnd | null): DriverView {
  return { out: () => out, errTail: () => errTail, ended: () => end };
}

function lines(...ls: string[]): string {
  return `${ls.join('\n')}\n`;
}

function report(failures: string, tail: string, stderr: string): string {
  return `driver reported: ${failures}; last events: ${tail}; stderr tail: ${stderr}`;
}

function endedExit1(name: string, rep: string): string {
  return `[s9/orchestration] driver exited before emitting ${name} (exit 1, signal null; ${rep})`;
}

async function rejectionOf(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('the wait resolved');
}

/** A clock that advances by `stepMs` on every sleep, recording each sleep's argument. */
function steppingClock(stepMs: number): { readonly sleeps: number[]; readonly opts: WaitOpts } {
  let t = 9_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    opts: {
      now: () => t,
      sleep: (ms) => {
        sleeps.push(ms);
        t += stepMs;
        return Promise.resolve();
      },
    },
  };
}

function fakeChild(): FakeChild {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
}

describe('waitDriverEvent', () => {
  it('rejects with the ended message naming exit code 1 and signal null', async () => {
    const driver = driverOf(lines(NOISE, A_OK, B_BAD), 'boom', END_1);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-c', 60_000, NO_SLEEP));
    expect(err).toBeInstanceOf(Error);
    const rep = report('S9-b ok:false {"why":"x"}', `${A_OK} ~ ${B_BAD}`, 'boom');
    expect(err.message).toBe(endedExit1('S9-c', rep));
  });

  it('rejects with the ended message naming a null exit code and the SIGKILL signal', async () => {
    const driver = driverOf('', '', { code: null, signal: 'SIGKILL' });
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-c', 60_000, NO_SLEEP));
    expect(err.message).toBe(
      '[s9/orchestration] driver exited before emitting S9-c (exit null, signal SIGKILL; ' +
        'driver reported: no failed milestone; last events: ; stderr tail: )',
    );
  });

  it('resolves with an arrived ok:true milestone even when the driver has ended', async () => {
    const driver = driverOf(lines(NOISE, A_OK, B_BAD), 'boom', END_1);
    const ev = await waitDriverEvent(driver, 'S9-a', 60_000, NO_SLEEP);
    expect(ev).toEqual({ step: 'S9-a', ok: true, data: { n: 1 } });
  });

  it('rejects with the ok:false message when the awaited milestone arrived ok:false', async () => {
    const driver = driverOf(lines(A_OK, B_BAD), '', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-b', 60_000, NO_SLEEP));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('[s9/orchestration] milestone S9-b arrived ok:false: {"why":"x"}');
  });

  it('rejects with the ok:false message when the awaited milestone carries no ok field', async () => {
    const driver = driverOf(lines('{"step":"S9-m","data":{"n":2}}'), '', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-m', 60_000, NO_SLEEP));
    expect(err.message).toBe('[s9/orchestration] milestone S9-m arrived ok:false: {"n":2}');
  });

  it('reports an arrived ok:false milestone on an ended driver with the ok:false message', async () => {
    const driver = driverOf(lines(A_OK, B_BAD), 'boom', END_1);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-b', 60_000, NO_SLEEP));
    expect(err.message).toBe('[s9/orchestration] milestone S9-b arrived ok:false: {"why":"x"}');
  });

  it('rejects with the ok:false message when the awaited milestone carries ok 1', async () => {
    const driver = driverOf(lines('{"step":"S9-m","ok":1,"data":{"n":3}}'), '', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-m', 50, NO_SLEEP));
    expect(err.message).toBe('[s9/orchestration] milestone S9-m arrived ok:false: {"n":3}');
  });

  it('rejects with the ok:false message when the awaited milestone carries ok "true"', async () => {
    const driver = driverOf(lines('{"step":"S9-m","ok":"true","data":{"n":4}}'), '', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-m', 50, NO_SLEEP));
    expect(err.message).toBe('[s9/orchestration] milestone S9-m arrived ok:false: {"n":4}');
  });

  it('lets the first event of the name decide: a later ok:true does not rescue an ok:false', async () => {
    const driver = driverOf(lines(B_BAD, '{"step":"S9-b","ok":true,"data":{"k":2}}'), '', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-b', 60_000, NO_SLEEP));
    expect(err.message).toBe('[s9/orchestration] milestone S9-b arrived ok:false: {"why":"x"}');
  });

  it('lets the first event of the name decide: a later ok:false does not spoil an ok:true', async () => {
    const out = lines(
      '{"step":"S9-b","ok":true,"data":{"k":1}}',
      '{"step":"S9-b","ok":false,"data":{"k":2}}',
    );
    const ev = await waitDriverEvent(driverOf(out, '', null), 'S9-b', 60_000, NO_SLEEP);
    expect(ev).toEqual({ step: 'S9-b', ok: true, data: { k: 1 } });
  });

  it('polls with sleep(500) between passes and resolves once the milestone appears', async () => {
    let text = lines(NOISE);
    const sleeps: number[] = [];
    const driver: DriverView = { out: () => text, errTail: () => '', ended: () => null };
    const opts: WaitOpts = {
      now: () => 0,
      sleep: (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 3) text += lines(A_OK);
        return Promise.resolve();
      },
    };
    const ev = await waitDriverEvent(driver, 'S9-a', 50, opts);
    expect(ev).toEqual({ step: 'S9-a', ok: true, data: { n: 1 } });
    expect(sleeps).toEqual([500, 500, 500]);
  });

  it('does not time out on pass count: a frozen clock keeps polling past ms / 500 passes', async () => {
    let text = '';
    let sleeps = 0;
    const driver: DriverView = { out: () => text, errTail: () => '', ended: () => null };
    const opts: WaitOpts = {
      now: () => 7_000_000,
      sleep: () => {
        sleeps += 1;
        if (sleeps === 10) text = lines(A_OK);
        return Promise.resolve();
      },
    };
    const ev = await waitDriverEvent(driver, 'S9-a', 50, opts);
    expect(ev).toEqual({ step: 'S9-a', ok: true, data: { n: 1 } });
    expect(sleeps).toBe(10);
  });

  it('rejects with the timeout message, carrying the driver report, once the clock passes ms', async () => {
    const clock = steppingClock(20);
    const driver = driverOf(lines(NOISE, A_OK, B_BAD), 'boom', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-c', 30, clock.opts));
    expect(err).toBeInstanceOf(Error);
    const rep = report('S9-b ok:false {"why":"x"}', `${A_OK} ~ ${B_BAD}`, 'boom');
    expect(err.message).toBe(`[s9/orchestration] S9-c not observed within 30ms (${rep})`);
    expect(clock.sleeps).toEqual([500, 500]);
  });

  it('times out only once elapsed time exceeds ms, not when it equals ms', async () => {
    const clock = steppingClock(25);
    const driver = driverOf('', '', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-c', 50, clock.opts));
    const rep = report('no failed milestone', '', '');
    expect(err.message).toBe(`[s9/orchestration] S9-c not observed within 50ms (${rep})`);
    expect(clock.sleeps).toEqual([500, 500, 500]);
  });

  it('times out on the first pass whose elapsed time is one past ms', async () => {
    const clock = steppingClock(1);
    const driver = driverOf('', '', null);
    const err = await rejectionOf(waitDriverEvent(driver, 'S9-c', 2, clock.opts));
    const rep = report('no failed milestone', '', '');
    expect(err.message).toBe(`[s9/orchestration] S9-c not observed within 2ms (${rep})`);
    expect(clock.sleeps).toEqual([500, 500, 500]);
  });

  it('reports an ended driver as ended even when the deadline has also passed', async () => {
    let calls = 0;
    const opts: WaitOpts = {
      now: () => {
        calls += 1;
        return calls === 1 ? 1_000_000 : 9_000_000_000;
      },
      sleep: (ms) => Promise.reject(new Error(`unexpected sleep(${ms})`)),
    };
    const err = await rejectionOf(waitDriverEvent(driverOf('', '', END_1), 'S9-c', 50, opts));
    expect(err.message).toBe(endedExit1('S9-c', report('no failed milestone', '', '')));
  });

  it('report counts every milestone whose ok is not exactly true as failed', async () => {
    const ls = [
      '{"step":"S9-n1","data":{"i":1}}',
      '{"step":"S9-n2","ok":"yes","data":{"i":2}}',
      '{"step":"S9-n3","ok":1,"data":{"i":3}}',
      '{"step":"S9-n4","ok":null,"data":{"i":4}}',
    ];
    const err = await rejectionOf(
      waitDriverEvent(driverOf(lines(...ls), '', END_1), 'S9-z', 50, NO_SLEEP),
    );
    const failures = [1, 2, 3, 4].map((i) => `S9-n${i} ok:false {"i":${i}}`).join(' | ');
    expect(err.message).toBe(endedExit1('S9-z', report(failures, ls.join(' ~ '), '')));
  });

  it('report lists only the failed milestones, in stream order', async () => {
    const out = lines(
      '{"step":"S9-1","ok":false,"data":{"i":1}}',
      '{"step":"S9-2","ok":true,"data":{"i":2}}',
      '{"step":"S9-3","ok":false,"data":{"i":3}}',
    );
    const err = await rejectionOf(waitDriverEvent(driverOf(out, '', END_1), 'S9-z', 1, NO_SLEEP));
    const failures = 'S9-1 ok:false {"i":1} | S9-3 ok:false {"i":3}';
    const tail = out.trim().split('\n').slice(-4).join(' ~ ');
    expect(err.message).toBe(endedExit1('S9-z', report(failures, tail, '')));
  });

  it('report keeps the last 5 failed milestones', async () => {
    const ls = [1, 2, 3, 4, 5, 6, 7].map((i) => `{"step":"S9-f${i}","ok":false,"data":{"i":${i}}}`);
    const err = await rejectionOf(
      waitDriverEvent(driverOf(lines(...ls), '', END_1), 'S9-z', 1, NO_SLEEP),
    );
    const failures = [3, 4, 5, 6, 7].map((i) => `S9-f${i} ok:false {"i":${i}}`).join(' | ');
    const tail = ls.slice(-4).join(' ~ ');
    expect(err.message).toBe(endedExit1('S9-z', report(failures, tail, '')));
  });

  it('report cuts each failed milestone data to its first 300 characters', async () => {
    const blob = 'x'.repeat(5000);
    const line = `{"step":"S9-big","ok":false,"data":{"blob":"${blob}"}}`;
    const err = await rejectionOf(
      waitDriverEvent(driverOf(lines(line), '', END_1), 'S9-z', 1, NO_SLEEP),
    );
    const d = `{"blob":"${blob}"}`.slice(0, 300);
    const rep = report(`S9-big ok:false ${d}`, line.slice(-900), '');
    expect(err.message).toBe(endedExit1('S9-z', rep));
  });

  it('report renders a failed milestone without data as undefined', async () => {
    const line = '{"step":"S9-q","ok":false}';
    const err = await rejectionOf(
      waitDriverEvent(driverOf(lines(line), '', END_1), 'S9-z', 1, NO_SLEEP),
    );
    expect(err.message).toBe(endedExit1('S9-z', report('S9-q ok:false undefined', line, '')));
  });

  it('report tail holds the last 4 JSON-looking lines, each trimmed', async () => {
    const ls = [1, 2, 3, 4, 5, 6].map((i) => `{"step":"S9-s${i}","ok":true}`);
    const out = lines(NOISE, ...ls.map((l) => `  ${l}  `), NOISE);
    const err = await rejectionOf(waitDriverEvent(driverOf(out, '', END_1), 'S9-z', 1, NO_SLEEP));
    const tail = ls.slice(-4).join(' ~ ');
    expect(err.message).toBe(endedExit1('S9-z', report('no failed milestone', tail, '')));
  });

  it('report tail is the joined lines cut to their last 900 characters', async () => {
    const ls = [1, 2, 3, 4, 5].map(
      (i) => `{"step":"S9-t${i}","ok":true,"data":"${'p'.repeat(300)}"}`,
    );
    const err = await rejectionOf(
      waitDriverEvent(driverOf(lines(...ls), '', END_1), 'S9-z', 1, NO_SLEEP),
    );
    const tail = ls.slice(-4).join(' ~ ').slice(-900);
    expect(err.message).toBe(endedExit1('S9-z', report('no failed milestone', tail, '')));
  });

  it('report stderr is the last 600 characters of the stderr tail', async () => {
    const errTail = 'a'.repeat(400) + 'b'.repeat(600);
    const err = await rejectionOf(
      waitDriverEvent(driverOf('', errTail, END_1), 'S9-z', 1, NO_SLEEP),
    );
    const rep = report('no failed milestone', '', 'b'.repeat(600));
    expect(err.message).toBe(endedExit1('S9-z', rep));
  });

  it('report skips non-JSON lines, a non-milestone object and a truncated last line', async () => {
    const truncated = '{"step":"S9-x","ok":fal';
    const odd = '{"step":5,"ok":false}';
    const out = `${NOISE}\n${A_OK}\n${odd}\n${NOISE}\n${truncated}`;
    const err = await rejectionOf(waitDriverEvent(driverOf(out, '', END_1), 'S9-x', 1, NO_SLEEP));
    const tail = `${A_OK} ~ ${odd} ~ ${truncated}`;
    expect(err.message).toBe(endedExit1('S9-x', report('no failed milestone', tail, '')));
  });
});

describe('trackDriver', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('out() appends string chunks as they arrive', () => {
    const child = fakeChild();
    const t = trackDriver(child);
    expect(t.out()).toBe('');
    child.stdout.emit('data', 'ab');
    expect(t.out()).toBe('ab');
    child.stdout.emit('data', 'cd\n');
    expect(t.out()).toBe('abcd\n');
  });

  it('out() decodes a multi-byte character split across two Buffer chunks whole', () => {
    const euro = String.fromCodePoint(0x20ac);
    const bytes = Buffer.from(`x${euro}y`, 'utf8');
    const child = fakeChild();
    const t = trackDriver(child);
    child.stdout.emit('data', bytes.subarray(0, 2));
    child.stdout.emit('data', bytes.subarray(2));
    expect(t.out()).toBe(`x${euro}y`);
  });

  it('out() decodes Buffer chunks as one UTF-8 stream wherever the bytes are cut', () => {
    const codePoint = fc.oneof(
      fc.integer({ min: 0, max: 0xd7ff }),
      fc.integer({ min: 0xe000, max: 0x10ffff }),
    );
    const text = fc.array(codePoint, { maxLength: 30 }).map((cps) => String.fromCodePoint(...cps));
    fc.assert(
      fc.property(text, fc.array(fc.nat(), { maxLength: 8 }), (s, rawCuts) => {
        const bytes = Buffer.from(s, 'utf8');
        const cuts = rawCuts.map((c) => c % (bytes.length + 1)).sort((a, b) => a - b);
        const child = fakeChild();
        const t = trackDriver(child);
        let from = 0;
        for (const cut of [...cuts, bytes.length]) {
          child.stdout.emit('data', bytes.subarray(from, cut));
          from = cut;
        }
        expect(t.out()).toBe(s);
      }),
    );
  });

  it('errTail() is the last 2000 characters of stderr', () => {
    const child = fakeChild();
    const t = trackDriver(child);
    child.stderr.emit('data', 'a'.repeat(500));
    child.stderr.emit('data', Buffer.from('b'.repeat(1000)));
    child.stderr.emit('data', 'c'.repeat(1000));
    expect(t.errTail()).toBe('b'.repeat(1000) + 'c'.repeat(1000));
  });

  it('errTail() decodes a multi-byte character split across two Buffer chunks whole', () => {
    const euro = String.fromCodePoint(0x20ac);
    const bytes = Buffer.from(`x${euro}y`, 'utf8');
    const child = fakeChild();
    const t = trackDriver(child);
    child.stderr.emit('data', bytes.subarray(0, 2));
    child.stderr.emit('data', bytes.subarray(2));
    expect(t.errTail()).toBe(`x${euro}y`);
  });

  it('stdout and stderr decode as two independent UTF-8 streams', () => {
    const euro = Buffer.from(String.fromCodePoint(0x20ac), 'utf8');
    const pound = Buffer.from(String.fromCodePoint(0xa3), 'utf8');
    const child = fakeChild();
    const t = trackDriver(child);
    child.stdout.emit('data', euro.subarray(0, 1));
    child.stderr.emit('data', pound.subarray(0, 1));
    child.stdout.emit('data', euro.subarray(1));
    child.stderr.emit('data', pound.subarray(1));
    expect(t.out()).toBe(String.fromCodePoint(0x20ac));
    expect(t.errTail()).toBe(String.fromCodePoint(0xa3));
  });

  it('errTail() holds all of a stderr shorter than 2000 characters', () => {
    const child = fakeChild();
    const t = trackDriver(child);
    child.stderr.emit('data', 'warn: one\n');
    child.stderr.emit('data', 'warn: two\n');
    expect(t.errTail()).toBe('warn: one\nwarn: two\n');
  });

  it('ended() is null until close, then the same close code and signal object every call', async () => {
    const child = fakeChild();
    const t = trackDriver(child);
    expect(t.ended()).toBeNull();
    child.emit('close', 1, null);
    const first = t.ended();
    expect(first).toEqual({ code: 1, signal: null });
    expect(t.ended()).toBe(first);
    await expect(t.whenEnded).resolves.toBe(first);
  });

  it('ended() records the signal of a close by signal', async () => {
    const child = fakeChild();
    const t = trackDriver(child);
    child.emit('close', null, 'SIGKILL');
    expect(t.ended()).toEqual({ code: null, signal: 'SIGKILL' });
    await expect(t.whenEnded).resolves.toBe(t.ended());
  });

  it('an exit with no close ends the driver 2000 ms later with the exit code and signal', async () => {
    const child = fakeChild();
    const t = trackDriver(child);
    let settled: DriverEnd | undefined;
    t.whenEnded.then((e) => {
      settled = e;
    });
    child.emit('exit', null, 'SIGTERM');
    expect(t.ended()).toBeNull();
    await vi.advanceTimersByTimeAsync(1999);
    expect(t.ended()).toBeNull();
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    const end = t.ended();
    expect(end).toEqual({ code: null, signal: 'SIGTERM' });
    await expect(t.whenEnded).resolves.toBe(end);
  });

  it('an exit with no close ends the driver after the graceMs it is given', async () => {
    const child = fakeChild();
    const t = trackDriver(child, 50);
    child.emit('exit', 3, null);
    await vi.advanceTimersByTimeAsync(49);
    expect(t.ended()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.ended()).toEqual({ code: 3, signal: null });
  });

  it('a close inside the grace ends the driver at once with the close code and signal', async () => {
    const child = fakeChild();
    const t = trackDriver(child);
    child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(500);
    expect(t.ended()).toBeNull();
    child.emit('close', 2, null);
    const end = t.ended();
    expect(end).toEqual({ code: 2, signal: null });
    await expect(t.whenEnded).resolves.toBe(end);
  });

  it('the grace running out after a close leaves the close record in place', async () => {
    const child = fakeChild();
    const t = trackDriver(child);
    child.emit('exit', 1, null);
    child.emit('close', 2, null);
    const end = t.ended();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.ended()).toBe(end);
    expect(end).toEqual({ code: 2, signal: null });
  });

  it('leaves no timer running once a close follows the exit', () => {
    const child = fakeChild();
    trackDriver(child);
    child.emit('exit', 0, null);
    expect(vi.getTimerCount()).toBe(1);
    child.emit('close', 0, null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a close after the grace changes nothing', async () => {
    const child = fakeChild();
    const t = trackDriver(child);
    child.emit('exit', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(2000);
    const end = t.ended();
    expect(end).toEqual({ code: null, signal: 'SIGKILL' });
    child.emit('close', 0, null);
    expect(t.ended()).toBe(end);
    expect(end).toEqual({ code: null, signal: 'SIGKILL' });
    await expect(t.whenEnded).resolves.toBe(end);
  });

  it('stdout arriving after exit and before the end is in out()', async () => {
    const child = fakeChild();
    const t = trackDriver(child);
    child.stdout.emit('data', 'a\n');
    child.emit('exit', 1, null);
    child.stdout.emit('data', Buffer.from(`${B_BAD}\n`));
    expect(t.out()).toBe(`a\n${B_BAD}\n`);
    await vi.advanceTimersByTimeAsync(1000);
    child.stdout.emit('data', 'tail\n');
    child.emit('close', 1, null);
    expect(t.out()).toBe(`a\n${B_BAD}\ntail\n`);
  });
});

describe('s9ShuttleDir', () => {
  it('moves onto a tall-grass tile on every one of 80 steps from the zone-0 spawn tile', async () => {
    const pkg = await loadWasmPkg();
    const map = (pkg.zone_map as (zoneId: number) => RawTileMap)(0);
    const open = (x: number, y: number): boolean =>
      x >= 0 &&
      y >= 0 &&
      x < map.width &&
      y < map.height &&
      map.walkable[y * map.width + x] === true;
    const grass = (x: number, y: number): boolean => map.grass[y * map.width + x] === true;
    // Spawn tile: game-core's spawn() (game-core/src/world.rs), where join_game puts a character.
    let x = 1;
    let y = 1;
    expect(open(x, y + 1), 'the South step off the spawn tile moves').toBe(true);
    y += 1;
    const misses: string[] = [];
    for (let n = 0; n < 80; n += 1) {
      const dir = s9ShuttleDir(n);
      let nx = x;
      if (dir === 'East') nx = x + 1;
      if (dir === 'West') nx = x - 1;
      if (nx === x || !open(nx, y)) {
        misses.push(`step ${n} ${dir} bumps at (${x},${y})`);
        continue;
      }
      x = nx;
      if (!grass(x, y)) misses.push(`step ${n} ${dir} lands on (${x},${y}), not tall grass`);
    }
    expect(misses).toEqual([]);
  });

  it('behaves the same when its own source text is evaluated alone', () => {
    const alone = new Function(`return (${s9ShuttleDir.toString()});`)() as ShuttleFn;
    const got = Array.from({ length: 80 }, (_, n) => alone(n));
    const want = Array.from({ length: 80 }, (_, n) => s9ShuttleDir(n));
    expect(got).toEqual(want);
    expect(got.every((d) => d === 'East' || d === 'West')).toBe(true);
  });
});

describe('checkAudienceRefusals', () => {
  const PREFIX = '[audience/http] ';
  const NO_ERROR_TEXT = `${PREFIX}no expected error text`;
  const CALL = 'call join_game: ';
  const SQL = 'sql: ';
  const CONTROL = 'listed audience, sql: ';
  const ACCOUNT = 'account rows: ';
  const PLAYER = 'player rows: ';
  const CLAUSES = [CALL, SQL, CONTROL, ACCOUNT, PLAYER];

  const sqlBody = (rows: number[][]): string =>
    JSON.stringify([
      {
        schema: { elements: [{ name: { some: 'id' }, algebraic_type: { U32: [] } }] },
        rows,
        total_duration_micros: 5,
        stats: {},
      },
    ]);
  const ERR = 'unrecognized audience';
  const REFUSED = { status: 403, body: ERR };
  const ONE_ROW = { status: 200, body: sqlBody([[1]]) };
  const COUNTS = { account: 2, player: 0 };
  const GOOD = {
    expectedError: ERR,
    call: REFUSED,
    sql: REFUSED,
    control: ONE_ROW,
    before: COUNTS,
    after: COUNTS,
  };

  /** Asserts that exactly `want` failed, in order, and returns the text of each failed clause. */
  function failedClauses(input: unknown, want: string[]): string[] {
    const got = checkAudienceRefusals(input);
    expect(got).toMatchObject({ ok: false, detail: '' });
    expect(got.reason.slice(0, PREFIX.length)).toBe(PREFIX);
    const parts = got.reason.slice(PREFIX.length).split('; ');
    const texts = parts.filter((p) => CLAUSES.some((c) => p.startsWith(c)));
    expect(texts.map((t) => CLAUSES.find((c) => t.startsWith(c)))).toEqual(want);
    return texts;
  }

  it.each([
    [2, 0],
    [3, 1],
  ])('passes with %i account and %i player rows unchanged rb-191.1 rb-191.2', (account, player) => {
    const counts = { account, player };
    const got = checkAudienceRefusals({ ...GOOD, before: counts, after: { ...counts } });
    expect(got.ok).toBe(true);
    expect(got.detail).toBe(
      `call=403 sql=403 listed_audience=200 account=${account}->${account} player=${player}->${player}`,
    );
  });

  const BAD_REPLIES: [string, { status: number; body: string } | undefined][] = [
    ['status 401 with the right body', { status: 401, body: ERR }],
    ['status 200 with the right body', { status: 200, body: ERR }],
    ['status 403 with another body', { status: 403, body: 'ownership required' }],
    ['status 403 with an empty body', { status: 403, body: '' }],
    ['a trailing newline in the body', { status: 403, body: `${ERR}\n` }],
    ['rows after the error text', { status: 403, body: ERR + sqlBody([[1]]) }],
    ['a missing reply', undefined],
  ];

  it.each(BAD_REPLIES)('the join_game call fails on %s rb-191.1', (_label, call) => {
    const [text] = failedClauses({ ...GOOD, call }, [CALL]);
    if (call) expect(text).toContain(String(call.status));
  });

  it.each(BAD_REPLIES)('the SQL query fails on %s rb-191.2', (_label, sql) => {
    const [text] = failedClauses({ ...GOOD, sql }, [SQL]);
    if (sql) expect(text).toContain(String(sql.status));
  });

  it.each<[string, { status: number; body: string } | undefined]>([
    ['status 403 with a row', { status: 403, body: sqlBody([[1]]) }],
    ['status 201 with a row', { status: 201, body: sqlBody([[1]]) }],
    ['status 200 with no row', { status: 200, body: sqlBody([]) }],
    ['status 200 with a body that is not JSON', { status: 200, body: 'not json' }],
    ['status 200 with a null body', { status: 200, body: 'null' }],
    ['status 200 with no statement result', { status: 200, body: '[]' }],
    ['a missing reply', undefined],
  ])('the listed audience query fails on %s rb-191.2', (_label, control) => {
    const [text] = failedClauses({ ...GOOD, control }, [CONTROL]);
    if (control) expect(text).toContain(String(control.status));
  });

  it('lists call and sql when the host no longer runs the connect reducer rb-191.1 rb-191.2', () => {
    const call = { status: 530, body: 'ownership required' };
    const texts = failedClauses({ ...GOOD, call, sql: ONE_ROW }, [CALL, SQL]);
    expect(texts[0]).toContain('530');
    expect(texts[1]).toContain('200');
  });

  it('lists call, sql and account when any audience is accepted rb-191.1 rb-191.2', () => {
    const call = { status: 200, body: '' };
    const after = { account: 3, player: 0 };
    failedClauses({ ...GOOD, call, sql: ONE_ROW, after }, [CALL, SQL, ACCOUNT]);
  });

  it('lists a refused control with a non-JSON body beside a bad call rb-191.1 rb-191.2', () => {
    const call = { status: 530, body: 'ownership required' };
    failedClauses({ ...GOOD, call, control: REFUSED }, [CALL, CONTROL]);
  });

  it.each<[string, unknown, unknown, string[]]>([
    ['one more account row', COUNTS, { account: 3, player: 0 }, [ACCOUNT]],
    ['one more player row', COUNTS, { account: 2, player: 1 }, [PLAYER]],
    ['one account row fewer', COUNTS, { account: 1, player: 0 }, [ACCOUNT]],
    ['one player row fewer', { account: 2, player: 1 }, COUNTS, [PLAYER]],
    [
      'a player row in place of an account row',
      COUNTS,
      { account: 1, player: 1 },
      [ACCOUNT, PLAYER],
    ],
    ['the same account count as text', COUNTS, { account: '2', player: 0 }, [ACCOUNT]],
    ['missing count records', undefined, undefined, [ACCOUNT, PLAYER]],
  ])('fails on %s rb-191.1', (_label, before, after, want) => {
    failedClauses({ ...GOOD, before, after }, want);
  });

  it.each([
    undefined,
    null,
    Number.NaN,
    -1,
    1.5,
    '2',
  ])('fails on equal counts of %s, which count nothing rb-191.1', (bad) => {
    const account = { ...COUNTS, account: bad };
    const player = { ...COUNTS, player: bad };
    failedClauses({ ...GOOD, before: account, after: account }, [ACCOUNT]);
    failedClauses({ ...GOOD, before: player, after: player }, [PLAYER]);
  });

  it.each<[string, unknown, unknown]>([
    ['missing', undefined, ERR],
    ['missing, as are both bodies', undefined, undefined],
    ['empty, as are both bodies', '', ''],
    ['a number equal to both bodies', 7, 7],
  ])('fails when the expected error is %s rb-191.1 rb-191.2', (_label, expectedError, body) => {
    const reply = { status: 403, body };
    const got = checkAudienceRefusals({ ...GOOD, expectedError, call: reply, sql: reply });
    expect(got).toEqual({ ok: false, reason: NO_ERROR_TEXT, detail: '' });
  });
});
