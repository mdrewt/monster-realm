// @vitest-environment happy-dom
/**
 * entry.test.ts: the page's module script takes a bind's return off the address bar and only then
 * asks for the client. `./main` is a stand-in that stays pending for the whole of each test, so
 * everything asserted here holds while the client has not loaded, and holds if it never does.
 *
 * Addresses and secrets are compared as booleans: no failure message prints one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BIND_RETURN_PATH, BIND_VERIFIER_KEY } from './net/bindTicket';

const CODE = `Cd_-${'c'.repeat(39)}`;
const VERIFIER = `Vf.~_-${'v'.repeat(37)}`;

/** One entry per request for main: whether the address was bare at that moment. */
let mainAsked: boolean[] = [];
let releaseMain: () => void = () => {};

const addressIs = (expected: string): boolean =>
  window.location.pathname + window.location.search + window.location.hash === expected;

/** Puts the page at `url` and returns a spy on the address replacements made after that. */
function arriveAt(url: string) {
  window.history.replaceState(null, '', url);
  expect(addressIs(url), 'precondition: the page is at the address').toBe(true);
  return vi.spyOn(window.history, 'replaceState');
}

function untilMainIsAsked(): Promise<void> {
  return vi.waitFor(
    () => {
      if (mainAsked.length === 0) throw new Error('main was not asked for');
    },
    { timeout: 4_000, interval: 5 },
  );
}

beforeEach(() => {
  mainAsked = [];
  const released = new Promise<void>((resolve) => {
    releaseMain = resolve;
  });
  vi.resetModules();
  // Registered per test: a mock's factory result outlives vi.resetModules().
  vi.doMock('./main', async () => {
    mainAsked.push(addressIs('/'));
    await released;
    return {};
  });
});

afterEach(async () => {
  releaseMain();
  await vi.dynamicImportSettled();
  vi.doUnmock('./main');
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  sessionStorage.clear();
});

describe('the page`s entry module', () => {
  it('settles while the client is still loading, and asks for it only once the return is off the address acs-19.1', async () => {
    sessionStorage.setItem(BIND_VERIFIER_KEY, VERIFIER);
    arriveAt(`${BIND_RETURN_PATH}#code=${CODE}`);
    // An entry that waits for main never settles here, and the test times out.
    await import('./entry');
    expect(addressIs('/'), 'the address is bare').toBe(true);
    expect(sessionStorage.getItem(BIND_VERIFIER_KEY) === null, 'the verifier is gone').toBe(true);
    await untilMainIsAsked();
    expect(mainAsked, 'asked for once, at a bare address').toEqual([true]);
  });

  it('leaves the code and verifier it took, once, for the client to read acs-19.1', async () => {
    sessionStorage.setItem(BIND_VERIFIER_KEY, VERIFIER);
    const replaced = arriveAt(`${BIND_RETURN_PATH}#code=${CODE}`);
    await import('./entry');
    expect(replaced.mock.calls.length, 'the entry took the return').toBe(1);
    const { PAGE_BIND_RETURN } = await import('./net/bindTicket');
    expect(PAGE_BIND_RETURN?.code === CODE, 'the code is held').toBe(true);
    expect(PAGE_BIND_RETURN?.verifier === VERIFIER, 'the verifier is held').toBe(true);
    expect(replaced.mock.calls.length, 'nothing took it again').toBe(1);
  });

  it('a malformed code is off the address too while the client has not loaded acs-19.2', async () => {
    arriveAt(`${BIND_RETURN_PATH}#code=short`);
    await import('./entry');
    await untilMainIsAsked();
    expect(addressIs('/'), 'the address is bare').toBe(true);
  });

  it('a page that is no return keeps its address and still asks for the client acs-19.1', async () => {
    const replaced = arriveAt('/#x');
    await import('./entry');
    await untilMainIsAsked();
    expect(addressIs('/#x'), 'the address is untouched').toBe(true);
    expect(replaced.mock.calls.length, 'nothing replaced it').toBe(0);
  });
});
