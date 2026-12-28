// The shell bridge as the client reads it: only the host's own `__MR_SHELL_HOST__`, read once,
// and only its own `openExternal`, `saveFile`, `accountToken`, `worldTicket`, `overlayOpen` and
// `showKeyboard` functions; anything else on it is left out.
import { describe, expect, it } from 'vitest';
import { readShellHost, SHELL_HOST_GLOBAL } from './shellHost';

const openExternal = (url: string): string => url;
const saveFile = (): string => 'saved';

function hostWith(value: unknown): object {
  const host = {};
  Object.defineProperty(host, SHELL_HOST_GLOBAL, { value, enumerable: true, configurable: true });
  return host;
}

describe('readShellHost', () => {
  // The preload and the page meet at this exact global name.
  it('[lpw-11.3] names the global __MR_SHELL_HOST__', () => {
    expect(SHELL_HOST_GLOBAL).toBe('__MR_SHELL_HOST__');
  });

  it('[lpw-11.3] answers both verbs as the same functions, in a new object', () => {
    const value = { openExternal, saveFile };
    const read = readShellHost(hostWith(value));
    expect(read).not.toBe(value);
    expect(Reflect.ownKeys(read).sort()).toEqual(['openExternal', 'saveFile']);
    expect(read.openExternal).toBe(openExternal);
    expect(read.saveFile).toBe(saveFile);
  });

  it.each([
    { label: 'openExternal', value: { openExternal }, keys: ['openExternal'] },
    { label: 'saveFile', value: { saveFile }, keys: ['saveFile'] },
  ])('[lpw-11.3] answers only $label when the bridge holds only that verb', ({ value, keys }) => {
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual(keys);
  });

  it('[lpw-11.3] answers {} when the host has no such property', () => {
    expect(Reflect.ownKeys(readShellHost({}))).toEqual([]);
    expect(Reflect.ownKeys(readShellHost(Object.create(null) as object))).toEqual([]);
  });

  it('[lpw-11.3] ignores an inherited bridge: only an own property is read', () => {
    const host = Object.create(hostWith({ openExternal, saveFile })) as object;
    expect(Reflect.ownKeys(readShellHost(host))).toEqual([]);
  });

  it.each([
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: 'a string', value: 'openExternal' },
    { label: 'a number', value: 1 },
    { label: 'true', value: true },
  ])('[lpw-11.3] answers {} when the bridge is $label', ({ value }) => {
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual([]);
  });

  it('[lpw-11.3] leaves out a verb that is not a function', () => {
    const value = { openExternal: 'https://store.example/', saveFile: { name: 'x.json' } };
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual([]);
  });

  it('[lpw-11.3] leaves out every member but the two verbs', () => {
    const value = { openExternal, saveFile, ipcRenderer: () => 1, require: () => 2, send: () => 3 };
    expect(Reflect.ownKeys(readShellHost(hostWith(value))).sort()).toEqual([
      'openExternal',
      'saveFile',
    ]);
  });

  it('[lpw-11.3] leaves out a symbol-keyed member', () => {
    const value = { saveFile, [Symbol('openExternal')]: openExternal };
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual(['saveFile']);
  });

  it('[lpw-11.3] leaves out verbs the bridge only inherits', () => {
    const value = Object.create({ openExternal, saveFile }) as object;
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual([]);
  });

  it('[lpw-11.3] reads a non-enumerable own bridge exactly once', () => {
    let reads = 0;
    const host = {};
    Object.defineProperty(host, SHELL_HOST_GLOBAL, {
      enumerable: false,
      get: () => {
        reads += 1;
        return { openExternal, saveFile };
      },
    });
    const read = readShellHost(host);
    expect(reads).toBe(1);
    expect(read.openExternal).toBe(openExternal);
    expect(read.saveFile).toBe(saveFile);
  });

  it('[lpw-11.3] lets an own accessor`s error propagate unchanged', () => {
    const boom = new Error('accessor refused (test)');
    const host = {};
    Object.defineProperty(host, SHELL_HOST_GLOBAL, {
      get: () => {
        throw boom;
      },
    });
    let caught: unknown;
    try {
      readShellHost(host);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
  });

  it('[acs-12.1] answers the accountToken verb as the same function, alone and beside the other two', () => {
    const accountToken = (): unknown => ({ kind: 'none' });
    const alone = readShellHost(hostWith({ accountToken }));
    expect(Reflect.ownKeys(alone)).toEqual(['accountToken']);
    expect(alone.accountToken).toBe(accountToken);
    const all = readShellHost(hostWith({ openExternal, saveFile, accountToken }));
    expect(Reflect.ownKeys(all).sort()).toEqual(['accountToken', 'openExternal', 'saveFile']);
    expect(all.accountToken).toBe(accountToken);
  });

  it.each([
    { label: 'is not a function', value: { saveFile, accountToken: 'aaa.bbb.ccc' } },
    {
      label: 'is only inherited',
      value: Object.assign(Object.create({ accountToken: () => 'x' }) as object, { saveFile }),
    },
  ])('[acs-12.2] leaves out an accountToken that $label, and keeps the verb beside it', ({
    value,
  }) => {
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual(['saveFile']);
  });

  const worldTicket = (): unknown => ({ kind: 'none' });

  it('[rb-176.1] answers the worldTicket verb as the same function when the bridge holds only that verb', () => {
    const alone = readShellHost(hostWith({ worldTicket }));
    expect(Reflect.ownKeys(alone)).toEqual(['worldTicket']);
    expect(alone.worldTicket).toBe(worldTicket);
  });

  it('[rb-176.1] answers the worldTicket verb beside the other three, each as its own function', () => {
    const accountToken = (): unknown => ({ kind: 'none' });
    const all = readShellHost(hostWith({ openExternal, saveFile, accountToken, worldTicket }));
    expect(Reflect.ownKeys(all).sort()).toEqual([
      'accountToken',
      'openExternal',
      'saveFile',
      'worldTicket',
    ]);
    expect(all.worldTicket).toBe(worldTicket);
    expect(all.accountToken).toBe(accountToken);
  });

  it.each([
    { label: 'is not a function', value: { saveFile, worldTicket: { kind: 'none' } } },
    {
      label: 'is only inherited',
      value: Object.assign(Object.create({ worldTicket }) as object, { saveFile }),
    },
  ])('[rb-176.2] leaves out a worldTicket that $label, and keeps the verb beside it', ({
    value,
  }) => {
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual(['saveFile']);
  });

  const overlayOpen = (): unknown => true;

  it('answers the overlayOpen verb as the same function, alone and beside another [sws-6.3]', () => {
    const alone = readShellHost(hostWith({ overlayOpen }));
    expect(Reflect.ownKeys(alone)).toEqual(['overlayOpen']);
    expect(alone.overlayOpen).toBe(overlayOpen);
    const both = readShellHost(hostWith({ saveFile, overlayOpen }));
    expect(Reflect.ownKeys(both).sort()).toEqual(['overlayOpen', 'saveFile']);
  });

  it.each([
    { label: 'is not a function', value: { saveFile, overlayOpen: true } },
    {
      label: 'is only inherited',
      value: Object.assign(Object.create({ overlayOpen }) as object, { saveFile }),
    },
  ])('leaves out an overlayOpen that $label, and keeps the verb beside it [sws-6.3]', ({
    value,
  }) => {
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual(['saveFile']);
  });
});

describe('readShellHost: the keyboard verb', () => {
  const showKeyboard = (): unknown => 'closed';

  it('answers the showKeyboard verb as the same function, alone and beside another [sws-7.1]', () => {
    const alone = readShellHost(hostWith({ showKeyboard }));
    expect(Reflect.ownKeys(alone)).toEqual(['showKeyboard']);
    expect(alone.showKeyboard).toBe(showKeyboard);
    const both = readShellHost(hostWith({ saveFile, showKeyboard }));
    expect(Reflect.ownKeys(both).sort()).toEqual(['saveFile', 'showKeyboard']);
    expect(both.showKeyboard).toBe(showKeyboard);
  });

  it.each([
    { label: 'is not a function', value: { saveFile, showKeyboard: 'closed' } },
    {
      label: 'is only inherited',
      value: Object.assign(Object.create({ showKeyboard }) as object, { saveFile }),
    },
  ])('leaves out a showKeyboard that $label, and keeps the verb beside it [sws-7.1]', ({
    value,
  }) => {
    expect(Reflect.ownKeys(readShellHost(hostWith(value)))).toEqual(['saveFile']);
  });
});
