// The page globals a desktop shell sets, and the types of their functions. Both hold functions
// and plain data only. Each shell implements them with its own bridge adapter (an Electron
// preload, a Tauri initialization script); the checks behind them run in the shell's process.

import type { SavedFile } from '../../../client/src/platform/handoff';
import type { WorldEntry } from './worldEntry';

/** The launcher page's global: an own, non-writable property the shell sets in the launcher
 *  window and in no other. */
export const LAUNCHER_BRIDGE_GLOBAL = '__MR_LAUNCHER__';

export type OpenWorldResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/** A world this shell hosts, as its list shows it. */
export interface WorldSummary {
  readonly id: string;
  readonly name: string;
  /** When it was last opened, in milliseconds since the epoch; `null`: never. */
  readonly lastPlayed: number | null;
  /** `false`: its files cannot be read, so it can be deleted and not opened. */
  readonly readable: boolean;
}

/** The worlds a shell hosts itself. The shell checks every argument again. */
export interface WorldsBridge {
  list(): Promise<WorldSummary[]>;
  /** Create a world named `name` and open it. */
  create(name: string): Promise<OpenWorldResult>;
  /** Open the world `id`; resolves once it has opened, or with the refusal. */
  open(id: string): Promise<OpenWorldResult>;
  /** Delete the world `id` once the player confirms in the shell's own dialog. */
  remove(id: string): Promise<OpenWorldResult>;
}

export interface LauncherBridge {
  /** Open the world at `entry`: the shell checks the address again and answers with a refusal
   *  the page shows, or opens the game window. */
  openWorld(entry: WorldEntry): Promise<OpenWorldResult>;
  /** Present only in a shell that hosts worlds. */
  readonly worlds?: WorldsBridge;
}

/** What became of a save: written where the player picked, the dialog dismissed, refused by the
 *  shell's check, or the write failed. */
export type SaveFileResult = 'saved' | 'cancelled' | 'refused' | 'failed';

/** The game page's shell bridge (`__MR_SHELL_HOST__`), as a shell implements it. */
export interface ShellBridge {
  /** Open `url` in the system browser when it is on the shell's allow-list; `false`: refused. */
  openExternal(url: string): Promise<boolean>;
  /** Write `file` where the player picks in a save dialog. */
  saveFile(file: SavedFile): Promise<SaveFileResult>;
}
