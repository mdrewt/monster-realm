// initSteam: the Steam binding loads only for a well-formed app id, and any failure leaves the
// shell running without Steam. steamTickets: one Web API ticket per call, from the client it
// holds or from a later connection to Steam.
import { describe, expect, it, vi } from 'vitest';
import {
  initSteam,
  type SteamBinding,
  type SteamClient,
  type SteamTicket,
  steamTickets,
} from './steam';

function ticket(): SteamTicket {
  return { getBytes: () => new Uint8Array([1, 2, 3]), cancel: () => undefined };
}

/** A Steam client whose ticket calls do as `give` does. */
function clientGiving(give: () => Promise<SteamTicket> = async () => ticket()) {
  const ask = vi.fn((_identity: string, _timeoutSeconds?: number) => give());
  const client: SteamClient = {
    auth: { getAuthTicketForWebApi: ask },
    callback: { register: () => undefined },
    utils: { showFloatingGamepadTextInput: async () => false },
  };
  return { client, ask };
}

function rig(faults: { load?: boolean; init?: boolean; overlay?: boolean } = {}) {
  const calls: string[] = [];
  const { client } = clientGiving();
  const binding: SteamBinding = {
    init(appId: number): SteamClient {
      calls.push(`init:${appId}`);
      if (faults.init === true) throw new Error('steam not running (test)');
      return client;
    },
    electronEnableSteamOverlay(): void {
      calls.push('overlay');
      if (faults.overlay === true) throw new Error('no overlay (test)');
    },
    SteamCallback: {},
  };
  const load = vi.fn((): SteamBinding => {
    calls.push('load');
    if (faults.load === true) throw new Error('binding missing (test)');
    return binding;
  });
  return { calls, load, client };
}

describe('initSteam', () => {
  it('loads, initialises with the app id, then enables the overlay', () => {
    const r = rig();
    expect(initSteam({ appIdText: '480', load: r.load })).toBe(r.client);
    expect(r.calls).toEqual(['load', 'init:480', 'overlay']);
  });

  it('trims the app id text', () => {
    const r = rig();
    expect(initSteam({ appIdText: ' 3141590\r\n', load: r.load })).toBe(r.client);
    expect(r.calls).toEqual(['load', 'init:3141590', 'overlay']);
  });

  it('accepts a ten-digit app id', () => {
    const r = rig();
    expect(initSteam({ appIdText: '1234567890', load: r.load })).toBe(r.client);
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
  ])('answers no client and loads nothing for the app id text %j', (appIdText) => {
    const r = rig();
    expect(initSteam({ appIdText, load: r.load })).toBeUndefined();
    expect(r.load).not.toHaveBeenCalled();
  });

  it('answers no client when the binding fails to load', () => {
    const r = rig({ load: true });
    expect(initSteam({ appIdText: '480', load: r.load })).toBeUndefined();
    expect(r.calls).toEqual(['load']);
  });

  it('answers no client and enables no overlay when init throws', () => {
    const r = rig({ init: true });
    expect(initSteam({ appIdText: '480', load: r.load })).toBeUndefined();
    expect(r.calls).toEqual(['load', 'init:480']);
  });

  it('[acs-12.2] answers no client when the overlay asked for cannot be enabled', () => {
    const r = rig({ overlay: true });
    expect(initSteam({ appIdText: '480', load: r.load })).toBeUndefined();
    expect(r.calls).toEqual(['load', 'init:480', 'overlay']);
  });

  it('[acs-12.1] without the overlay answers the client and never enables it', () => {
    const r = rig({ overlay: true });
    expect(initSteam({ appIdText: '480', load: r.load, overlay: false })).toBe(r.client);
    expect(r.calls).toEqual(['load', 'init:480']);
  });

  it('[acs-12.2] without the overlay answers no client when Steam is not running', () => {
    const r = rig({ init: true });
    expect(initSteam({ appIdText: '480', load: r.load, overlay: false })).toBeUndefined();
  });
});

describe('steamTickets', () => {
  it('[acs-12.1] asks the client it was given for a ticket for the account service', async () => {
    const given = ticket();
    const { client, ask } = clientGiving(async () => given);
    const connect = vi.fn((): SteamClient | undefined => undefined);
    expect(await steamTickets({ client, connect })()).toBe(given);
    expect(ask.mock.calls).toEqual([['monster-realm-account', 20]]);
    expect(connect).not.toHaveBeenCalled();
  });

  it('[acs-12.1] connects once when it has no client, then keeps the one it got', async () => {
    const { client, ask } = clientGiving();
    const connect = vi.fn((): SteamClient | undefined => client);
    const next = steamTickets({ client: undefined, connect });
    expect(await next()).toBeDefined();
    expect(await next()).toBeDefined();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: 'finds no Steam', fail: (): undefined => undefined },
    {
      label: 'throws',
      fail: (): undefined => {
        throw new Error('steam not running (test)');
      },
    },
  ])('[acs-12.2] gives no ticket when connecting $label, and connects again next time', async ({
    fail,
  }) => {
    const { client } = clientGiving();
    const connect = vi.fn((): SteamClient | undefined => client).mockImplementationOnce(fail);
    const next = steamTickets({ client: undefined, connect });
    expect(await next()).toBeUndefined();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(await next()).toBeDefined();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: 'rejects', fail: () => Promise.reject(new Error('timed out (test)')) },
    {
      label: 'throws',
      fail: (): Promise<SteamTicket> => {
        throw new Error('steam went away (test)');
      },
    },
  ])('[acs-12.2] gives no ticket and drops the client when its ticket call $label', async ({
    fail,
  }) => {
    const first = clientGiving(fail);
    const second = clientGiving();
    const connect = vi.fn((): SteamClient | undefined => second.client);
    const next = steamTickets({ client: first.client, connect });
    expect(await next()).toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    expect(await next()).toBeDefined();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(first.ask).toHaveBeenCalledTimes(1);
    expect(second.ask).toHaveBeenCalledTimes(1);
  });
});

/** The number the fake binding lists for `GameOverlayActivated`. */
const OVERLAY_ID = 331;

type Fault = 'load' | 'init' | 'overlay' | 'register' | 'first ticket';

/** A binding that behaves as the real one does: each `init` answers a new client, and what was
 *  registered before it reports nothing afterwards. `calls` holds every step in order, what
 *  `onOverlay` was told included. */
function overlayRig(
  fault?: Fault,
  listed: SteamBinding['SteamCallback'] = { GameOverlayActivated: OVERLAY_ID },
) {
  const calls: string[] = [];
  let inits = 0;
  let live: { id: number; handler: (payload: unknown) => void }[] = [];
  const failAt = (step: Fault): void => {
    if (fault === step) throw new Error(`${step} failed (test)`);
  };
  const newClient = (nth: number): SteamClient => ({
    auth: {
      getAuthTicketForWebApi: async () => {
        if (nth === 1) failAt('first ticket');
        return ticket();
      },
    },
    callback: {
      register: (id, handler) => {
        calls.push(`register ${id} on client ${nth}`);
        failAt('register');
        if (nth === inits) live.push({ id, handler });
        return { disconnect: () => undefined };
      },
    },
    utils: { showFloatingGamepadTextInput: async () => false },
  });
  const binding: SteamBinding = {
    init: () => {
      calls.push('init');
      inits += 1;
      live = [];
      failAt('init');
      return newClient(inits);
    },
    electronEnableSteamOverlay: () => {
      calls.push('overlay');
      failAt('overlay');
    },
    SteamCallback: listed,
  };
  const load = (): SteamBinding => {
    calls.push('load');
    failAt('load');
    return binding;
  };
  const onOverlay = vi.fn((open: boolean): void => {
    calls.push(`told ${open}`);
  });
  /** Steam runs the overlay's callback with `payload`. */
  const activate = (payload: unknown): void => {
    for (const { id, handler } of [...live]) {
      if (id === listed.GameOverlayActivated) handler(payload);
    }
  };
  const registered = (): string[] => calls.filter((call) => call.startsWith('register'));
  return { calls, binding, load, onOverlay, activate, registered };
}

describe('initSteam: what Steam says of its overlay', () => {
  it('says closed before the binding loads, and registers once, as the last step [sws-6.1]', () => {
    const { calls, load, onOverlay } = overlayRig();
    expect(initSteam({ appIdText: '480', load, onOverlay })).toBeDefined();
    expect(calls).toEqual([
      'told false',
      'load',
      'init',
      'overlay',
      `register ${OVERLAY_ID} on client 1`,
    ]);
  });

  it.each([
    undefined,
    'abc',
  ])('says closed and loads nothing for the app id text %j [sws-6.1]', (appIdText) => {
    const { calls, load, onOverlay } = overlayRig();
    expect(initSteam({ appIdText, load, onOverlay })).toBeUndefined();
    expect(calls).toEqual(['told false']);
  });

  it('registers where the overlay`s drawing is not asked for [sws-6.1]', () => {
    const { calls, load, onOverlay } = overlayRig();
    expect(initSteam({ appIdText: '480', load, overlay: false, onOverlay })).toBeDefined();
    expect(calls).toEqual(['told false', 'load', 'init', `register ${OVERLAY_ID} on client 1`]);
  });

  it.each([
    'load',
    'init',
    'overlay',
  ] as const)('says closed, registers nothing and answers no client when the step %s throws [sws-6.1]', (fault) => {
    const { load, onOverlay, registered } = overlayRig(fault);
    expect(initSteam({ appIdText: '480', load, onOverlay })).toBeUndefined();
    expect(onOverlay.mock.calls).toEqual([[false]]);
    expect(registered()).toEqual([]);
  });

  it('tells each opening and closing Steam reports [sws-6.1]', () => {
    const { load, onOverlay, activate } = overlayRig();
    initSteam({ appIdText: '480', load, onOverlay });
    onOverlay.mockClear();
    activate({ active: true });
    activate({ active: false });
    activate({ active: true });
    expect(onOverlay.mock.calls).toEqual([[true], [false], [true]]);
  });

  it.each<{ label: string; payload: unknown }>([
    { label: 'null', payload: null },
    { label: 'undefined', payload: undefined },
    { label: '{}', payload: {} },
    { label: '{ active: 1 }', payload: { active: 1 } },
    { label: "{ active: 'true' }", payload: { active: 'true' } },
    { label: 'an object that only inherits active', payload: Object.create({ active: true }) },
  ])('takes the payload $label as closed [sws-6.1]', ({ payload }) => {
    const { load, onOverlay, activate } = overlayRig();
    initSteam({ appIdText: '480', load, onOverlay });
    onOverlay.mockClear();
    activate(payload);
    expect(onOverlay.mock.calls).toEqual([[false]]);
  });

  it('answers the client and registers nothing when the binding lists no such callback [sws-6.1]', () => {
    const { calls, load, onOverlay } = overlayRig(undefined, {});
    expect(initSteam({ appIdText: '480', load, onOverlay })).toBeDefined();
    expect(calls).toEqual(['told false', 'load', 'init', 'overlay']);
  });

  it('registers for a callback whose number is 0 [sws-6.1]', () => {
    const { load, onOverlay, registered } = overlayRig(undefined, { GameOverlayActivated: 0 });
    initSteam({ appIdText: '480', load, onOverlay });
    expect(registered()).toEqual(['register 0 on client 1']);
  });

  it('answers the client when the registration throws [sws-6.1]', () => {
    const { load, onOverlay, registered } = overlayRig('register');
    expect(initSteam({ appIdText: '480', load, onOverlay })).toBeDefined();
    expect(registered()).toHaveLength(1);
  });

  it('answers the client when the binding has no list of callbacks at all [sws-6.1]', () => {
    const { binding, onOverlay } = overlayRig();
    const bare = { ...binding, SteamCallback: undefined } as unknown as SteamBinding;
    expect(initSteam({ appIdText: '480', load: () => bare, onOverlay })).toBeDefined();
    expect(onOverlay.mock.calls).toEqual([[false]]);
  });

  it('answers the client when it takes no registrations at all [sws-6.1]', () => {
    const { binding, onOverlay } = overlayRig();
    const bare = { auth: clientGiving().client.auth } as unknown as SteamClient;
    const load = (): SteamBinding => ({ ...binding, init: () => bare });
    expect(initSteam({ appIdText: '480', load, onOverlay })).toBe(bare);
    expect(onOverlay.mock.calls).toEqual([[false]]);
  });

  it('keeps a listener that throws out of its answer and out of Steam`s callback [sws-6.1]', () => {
    const { load, activate } = overlayRig();
    const onOverlay = vi.fn((_open: boolean): void => {
      throw new Error('window destroyed (test)');
    });
    expect(initSteam({ appIdText: '480', load, onOverlay })).toBeDefined();
    expect(() => activate({ active: true })).not.toThrow();
    expect(onOverlay.mock.calls).toEqual([[false], [true]]);
  });

  it('registers nothing when nobody listens [sws-6.1]', () => {
    const { calls, load } = overlayRig();
    expect(initSteam({ appIdText: '480', load })).toBeDefined();
    expect(calls).toEqual(['load', 'init', 'overlay']);
  });
});

describe('initSteam and steamTickets: Steam is connected to again', () => {
  /** The app's start with the overlay then open, and a first client whose ticket call fails. */
  function started() {
    const rig = overlayRig('first ticket');
    const { load, onOverlay } = rig;
    const next = steamTickets({
      client: initSteam({ appIdText: '480', load, onOverlay }),
      connect: () => initSteam({ appIdText: '480', load, overlay: false, onOverlay }),
    });
    rig.activate({ active: true });
    expect(onOverlay.mock.calls, 'precondition: open').toEqual([[false], [true]]);
    onOverlay.mockClear();
    return { ...rig, next };
  }

  it('a failed ticket call says nothing of the overlay [sws-6.1]', async () => {
    const { next, onOverlay, registered } = started();
    expect(await next()).toBeUndefined();
    expect(onOverlay).not.toHaveBeenCalled();
    expect(registered()).toHaveLength(1);
  });

  it('the connection after it says closed, and registers on the client it got [sws-6.1]', async () => {
    const { next, onOverlay, registered } = started();
    await next();
    expect(await next()).toBeDefined();
    expect(onOverlay.mock.calls).toEqual([[false]]);
    expect(registered()).toEqual([
      `register ${OVERLAY_ID} on client 1`,
      `register ${OVERLAY_ID} on client 2`,
    ]);
  });

  it('an opening after that connection is told once [sws-6.1]', async () => {
    const { next, onOverlay, activate } = started();
    await next();
    await next();
    onOverlay.mockClear();
    activate({ active: true });
    expect(onOverlay.mock.calls).toEqual([[true]]);
  });
});
