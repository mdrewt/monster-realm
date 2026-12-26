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
  const client: SteamClient = { auth: { getAuthTicketForWebApi: ask } };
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
