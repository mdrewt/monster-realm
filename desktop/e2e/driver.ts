// The interface the desktop end-to-end spec is written against. One driver per shell implements
// it; the spec reads nothing a driver does not give here, so no driver's extra reach leaks into
// a check.

import { electronDriver } from './electronDriver';
import { tauriDriver } from './tauriDriver';

/** A window by the page it holds: the launcher or the game. */
export type WindowKind = 'launcher' | 'game';

/** A shell the spec runs under. */
export type ShellName = 'electron' | 'tauri';

export interface ShellWindow {
  /** Evaluate a JavaScript expression (it may be a promise) in the page and answer its value
   *  through JSON (`undefined` becomes `null`). Rejects when the expression throws or the window
   *  is gone. */
  evaluate<T>(expression: string): Promise<T>;
  /** Press one key in the window, by its `KeyboardEvent.key` name. */
  press(key: string): Promise<void>;
  /** Type text into the focused element. */
  type(text: string): Promise<void>;
}

export interface ShellApp {
  /** The open window of `kind`, waiting up to `timeoutMs` (default 30000) for it to exist and
   *  finish loading. */
  window(kind: WindowKind, timeoutMs?: number): Promise<ShellWindow>;
  /** How many windows of `kind` are open now. */
  count(kind: WindowKind): Promise<number>;
  /** Directories a download could land in. */
  readonly downloadDirs: readonly string[];
  /** Every address the app has handed the system browser since it started, in order. The driver
   *  takes each hand-off in the browser's place, so a run opens none. */
  externalOpens(): Promise<string[]>;
  /** Resolves when the app's process has exited by itself within `timeoutMs`; rejects otherwise. */
  exited(timeoutMs: number): Promise<void>;
  /** Quit the app; nothing when it already exited. */
  close(): Promise<void>;
}

export interface ShellDriver {
  /** Which shell this driver starts. */
  readonly shell: ShellName;
  /** The origin of each window's page under this shell on this system. */
  readonly origins: Readonly<Record<WindowKind, string>>;
  /** Start the app over `userDataDir`. `steam` is the path of a Steam control file
   *  (./steamRig.ts): the app is then started with a stand-in Steam client that does what the
   *  file says at each call. Without it the app meets whatever Steam the machine has. */
  start(userDataDir: string, options?: { readonly steam?: string }): Promise<ShellApp>;
}

/** The driver of the shell under test, named by `MR_SHELL` (default `electron`). */
export function shellDriver(): ShellDriver {
  const shell = process.env.MR_SHELL ?? 'electron';
  if (shell === 'electron') return electronDriver();
  if (shell === 'tauri') return tauriDriver();
  throw new Error(`no desktop e2e driver for the shell ${JSON.stringify(shell)}`);
}
