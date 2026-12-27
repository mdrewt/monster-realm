// The shell bridge: the functions a desktop shell supplies in place of a hand-off port's browser
// code. The shell sets it as a page global before the client module runs, by the hook that sets
// the shell document; a browser tab has none.
//
// PURE and free of `import.meta`: the desktop shells import the global's name from here.

import type { SavedFile } from './handoff';
import type { FieldRect } from './keyboard';

/** The page global holding the bridge: an own property of `globalThis`. */
export const SHELL_HOST_GLOBAL = '__MR_SHELL_HOST__';

/** The verbs a shell may override. One it does not hold runs the browser's code. */
export interface ShellHost {
  readonly openExternal?: (url: string) => unknown;
  readonly saveFile?: (file: SavedFile) => unknown;
  /** The account token of the player the shell signed in; what it answers is read by
   *  `net/credentialDecision.ts` `shellAccountOutcome`. */
  readonly accountToken?: () => unknown;
  /** A one-use ticket for the world this page shows; what it answers is read by
   *  `net/worldTicket.ts` `createShellTicketSource`. */
  readonly worldTicket?: () => unknown;
  /** Whether the shell's overlay is over this window; what it answers is read by
   *  `platform/overlay.ts` `overlayReason`. */
  readonly overlayOpen?: () => unknown;
  /** Ask the shell for its on-screen keyboard over a field; what it answers is read by
   *  `platform/keyboard.ts` `showKeyboard`. */
  readonly showKeyboard?: (field: FieldRect) => unknown;
}

const VERBS = [
  'openExternal',
  'saveFile',
  'accountToken',
  'worldTicket',
  'overlayOpen',
  'showKeyboard',
] as const;

/**
 * The bridge of `host`: its own `__MR_SHELL_HOST__` property, read once. `{}` when `host` has
 * none or it is not an object; an inherited property is not a bridge. The answer is a new object
 * holding each known verb the bridge has as an own function; every other member is left out.
 * Nothing is caught, so an accessor that throws makes this throw.
 */
export function readShellHost(host: object): ShellHost {
  if (!Object.hasOwn(host, SHELL_HOST_GLOBAL)) return {};
  const bridge = (host as Record<string, unknown>)[SHELL_HOST_GLOBAL];
  if (typeof bridge !== 'object' || bridge === null) return {};
  const verbs: { -readonly [K in keyof ShellHost]: ShellHost[K] } = {};
  for (const verb of VERBS) {
    const member: unknown = Object.hasOwn(bridge, verb)
      ? (bridge as Record<string, unknown>)[verb]
      : undefined;
    if (typeof member === 'function') verbs[verb] = member as never;
  }
  return verbs;
}
