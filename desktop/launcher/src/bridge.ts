// The page globals a desktop shell sets, and the types of their functions. Both hold functions
// and plain data only. Each shell implements them with its own bridge adapter (an Electron
// preload, a Tauri initialization script); the checks behind them run in the shell's process.

import type { SavedFile } from '../../../client/src/platform/handoff';
import type { WorldEntry } from './worldEntry';

export { SHELL_CONFIG_GLOBAL } from '../../../client/src/net/shellDocument';
export { SHELL_HOST_GLOBAL } from '../../../client/src/platform/shellHost';

/** The launcher page's global: an own, non-writable property the shell sets in the launcher
 *  window and in no other. */
export const LAUNCHER_BRIDGE_GLOBAL = '__MR_LAUNCHER__';

export type OpenWorldResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface LauncherBridge {
  /** Open the world at `entry`: the shell checks the address again and answers with a refusal
   *  the page shows, or opens the game window. */
  openWorld(entry: WorldEntry): Promise<OpenWorldResult>;
}

/** What became of a save: written where the player picked, the dialog dismissed, refused by the
 *  shell's check, or the write failed. */
export type SaveFileResult = 'saved' | 'cancelled' | 'refused' | 'failed';

/** The game page's shell bridge (`SHELL_HOST_GLOBAL`), as a shell implements it. */
export interface ShellBridge {
  /** Open `url` in the system browser when it is on the shell's allow-list; `false`: refused. */
  openExternal(url: string): Promise<boolean>;
  /** Write `file` where the player picks in a save dialog. */
  saveFile(file: SavedFile): Promise<SaveFileResult>;
}
