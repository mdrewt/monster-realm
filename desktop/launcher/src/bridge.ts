// The page globals a desktop shell sets, and the types of their functions. Both hold functions
// and plain data only. Each shell implements them with its own bridge adapter (an Electron
// preload, a Tauri initialization script); the checks behind them run in the shell's process.

import type { SavedFile } from '../../../client/src/platform/handoff';
import type { FieldRect, KeyboardAnswer } from '../../../client/src/platform/keyboard';
import type { WorldEntry } from './worldEntry';

/** The launcher page's global: an own, non-writable property the shell sets in the launcher
 *  window and in no other. */
export const LAUNCHER_BRIDGE_GLOBAL = '__MR_LAUNCHER__';

export type OpenWorldResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      /** The world's door asked for its password (`required`), refused the one given (`wrong`)
       *  or takes no more attempts for now (`locked`). */
      readonly password?: 'required' | 'wrong' | 'locked';
    };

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
  /** Delete the world `id`. The page asks the player first: the shell asks nobody. */
  remove(id: string): Promise<OpenWorldResult>;
  /** Present only in a shell that opens its worlds to friends. */
  readonly friends?: FriendsBridge;
  /** Whether world `id` sends telemetry: with `on` given, the setting is changed first. It is
   *  off until the world's player turns it on, and a change takes effect the next time the world
   *  is opened. Present only in a shell that hosts worlds. */
  telemetry?(id: string, on?: boolean): Promise<TelemetryResult>;
}

/** A world's telemetry setting as it is stored, or why it was not read or changed. */
export type TelemetryResult =
  | { readonly ok: true; readonly on: boolean }
  | { readonly ok: false; readonly reason: string };

/** Who may join a world opened to friends: anyone who has its invite, or only those who also
 *  give its password. */
export type AccessRule = 'open' | 'password';

/** A hosted world's settings for friends, and whether it is open to them now. */
export interface FriendsStatus {
  /** The host's choice; `null` until they have made one. */
  readonly access: AccessRule | null;
  /** Whether the world has a password kept. */
  readonly passwordSet: boolean;
  /** This computer's addresses a friend could reach. */
  readonly addresses: readonly string[];
  /** The address the world listens on and the invite to give out; `null` while it is closed. */
  readonly open: { readonly address: string; readonly invite: string } | null;
}

export type FriendsResult =
  | { readonly ok: true; readonly status: FriendsStatus }
  | { readonly ok: false; readonly reason: string };

export interface FriendsRequest {
  readonly access: AccessRule;
  /** A new password for the world; absent keeps the one it has. */
  readonly password?: string;
  readonly address: string;
}

/** Opening a hosted world to friends and closing it again. The shell checks every argument. */
export interface FriendsBridge {
  /** The world being played now when this shell hosts it from its list, else `null`. */
  hosted(): Promise<{ readonly id: string; readonly name: string } | null>;
  status(id: string): Promise<FriendsResult>;
  /** Open world `id` to friends, starting it first when it is not the one being played. */
  open(id: string, request: FriendsRequest): Promise<FriendsResult>;
  close(): Promise<FriendsResult>;
  /** Put the open world's invite on the clipboard; `false` when none is open. */
  copyInvite(): Promise<boolean>;
  /** Bring the game's window to the front with the focus; nothing when none is open. */
  showGame(): Promise<void>;
}

/** What happened to a world and why, as the shell tells the player. */
export interface ShellMessage {
  /** The shell's own number for it. */
  readonly id: number;
  readonly title: string;
  readonly text: string;
}

/** The shell's messages for the player. It holds each until the page says it was closed, so a page
 *  that is loaded again is given the one it was showing. */
export interface MessagesBridge {
  /** The oldest message held, or `null`. `closed` is the id of the one the player has closed: the
   *  shell lets go of it first. */
  next(closed?: number): Promise<ShellMessage | null>;
  /** Call `listener` each time the shell holds another message. */
  onHeld(listener: () => void): void;
}

export interface LauncherBridge {
  /** Open the world at `entry`: the shell checks the address again and answers with a refusal
   *  the page shows, or opens the game window. `password` is the world's, for a server whose
   *  door asked for it. */
  openWorld(entry: WorldEntry, password?: string): Promise<OpenWorldResult>;
  /** Present only in a shell that hosts worlds. */
  readonly worlds?: WorldsBridge;
  /** Present only in a shell whose build can name an official server. */
  readonly official?: OfficialBridge;
  /** Present only in the Electron app. */
  readonly messages?: MessagesBridge;
  /** Whether Steam's overlay is open, as the shell last told this window; a key or pointer press
   *  the page gets makes it closed until the shell next says it opened, but for a key press while
   *  the overlay is the keyboard this page asked for (`showKeyboard`). The preload answers it
   *  itself. Present only in the Electron app, where it says closed while Steam reports nothing. */
  overlayOpen?(): boolean;
  /** Ask Steam for its on-screen keyboard clear of `field`, a rectangle in CSS pixels of the page.
   *  `closed`: it was shown and the request has ended. `unavailable`: Steam drew none, or reported
   *  none open within a second. `busy`: an earlier request, this page's or the game's, is pending or
   *  the overlay is open, so Steam's keyboard may be drawn. Present only in the Electron app. */
  showKeyboard?(field: FieldRect): Promise<KeyboardAnswer>;
}

/** The official server a shell's build names. The page names no address: the shell holds it. */
export interface OfficialBridge {
  /** Whether this build names an official server the shell can open. */
  offered(): Promise<boolean>;
  /** Open the official server's game window, or answer with the refusal to show. */
  open(): Promise<OpenWorldResult>;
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
  /** The account token of the player the shell signed in, for the page of the official server's
   *  window; every other window is answered `none`. Present only in a shell that signs in. */
  accountToken?(): Promise<AccountTokenResult>;
  /** A one-use ticket for the world this window shows, which that world checks the player's
   *  account with. It takes no argument: the shell names the world itself. Present only in a
   *  shell whose build names an account service for worlds. */
  worldTicket?(): Promise<WorldTicketResult>;
  /** Steam's overlay over this window: `LauncherBridge.overlayOpen`, for the game page. */
  overlayOpen?(): boolean;
  /** Steam's on-screen keyboard over a field of this page: `LauncherBridge.showKeyboard`, for the
   *  game page. */
  showKeyboard?(field: FieldRect): Promise<KeyboardAnswer>;
}

/** What the shell answers a game page that asks for its player's account token. */
export type AccountTokenResult =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'steam-not-running' }
  /** The account service refused the player's Steam ticket. */
  | { readonly kind: 'refused' }
  /** No usable answer came; nothing was learnt about the player. */
  | { readonly kind: 'unavailable' }
  /** This window's server takes no account from the shell. */
  | { readonly kind: 'none' };

/** What the shell answers a game page that asks for its world's ticket. */
export type WorldTicketResult =
  | { readonly kind: 'ticket'; readonly ticket: string }
  | { readonly kind: 'steam-not-running' }
  /** The account service refused the player's Steam ticket. */
  | { readonly kind: 'refused' }
  /** No usable answer came, or one was asked for too soon after a failure. */
  | { readonly kind: 'unavailable' }
  /** The shell asks for no ticket for this window: nothing it checked vouches for the server, the
   *  window shows the official server, or the caller is not the game page. */
  | { readonly kind: 'none' };
