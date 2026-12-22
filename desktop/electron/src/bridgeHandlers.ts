// The checks behind the bridge's functions, in the shell's own process. Each handler is told
// whether its caller is the window it serves and trusts nothing else the page sent; what it does
// to the system (the browser, a save dialog, a new window) is handed in.

import type { OpenWorldResult, SaveFileResult } from '../../launcher/src/bridge';
import { worldEntryFromValue } from '../../launcher/src/worldEntry';
import {
  content_security_policy,
  external_allowed,
  private_document,
  saved_file_refusal,
  world_origin,
} from './core';
import { isOwnUrl } from './origin';

/**
 * Whether a call came from `win`'s own page: the window exists, the caller is its contents and
 * that contents' main frame, and the frame is at the app's address on `scheme`. A subframe,
 * another window, a closed window and a frame that left the scheme are all refused.
 */
export function senderIs(
  event: { readonly sender: unknown; readonly senderFrame: { readonly url: string } | null },
  win:
    | { isDestroyed(): boolean; readonly webContents: { readonly mainFrame: unknown } }
    | undefined,
  scheme: string,
): boolean {
  return (
    win !== undefined &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame !== null &&
    event.senderFrame === win.webContents.mainFrame &&
    isOwnUrl(event.senderFrame.url, scheme)
  );
}

/** How long after one address was opened the next is refused, so a page cannot fill the
 *  player's browser with tabs. */
const OPEN_EXTERNAL_GAP_MS = 1000;

/** `openExternal`: opens `url` only when it is on the shell's allow-list. */
export function openExternalHandler(deps: {
  open(url: string): void;
  now(): number;
}): (trusted: boolean, url: unknown) => boolean {
  let lastOpened: number | undefined;
  return (trusted, url) => {
    if (!trusted || typeof url !== 'string' || !external_allowed(url)) return false;
    const now = deps.now();
    if (lastOpened !== undefined && now - lastOpened < OPEN_EXTERNAL_GAP_MS) return false;
    lastOpened = now;
    deps.open(url);
    return true;
  };
}

/** The own string member `key` of `value`, or `undefined`. */
function ownString(value: object, key: string): string | undefined {
  const member: unknown = Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
  return typeof member === 'string' ? member : undefined;
}

/**
 * `saveFile`: writes the file's text only to the path the player picks in a dialog that suggests
 * its name, after `saved_file_refusal` accepts the name, type and size. One save at a time. The
 * text is never logged.
 */
export function saveFileHandler(deps: {
  pickPath(suggestedName: string): Promise<string | undefined>;
  write(path: string, text: string): Promise<void>;
}): (trusted: boolean, file: unknown) => Promise<SaveFileResult> {
  let saving = false;
  return async (trusted, file) => {
    if (!trusted || saving || typeof file !== 'object' || file === null) return 'refused';
    const name = ownString(file, 'name');
    const mimeType = ownString(file, 'mimeType');
    const text = ownString(file, 'text');
    if (name === undefined || mimeType === undefined || text === undefined) return 'refused';
    const bytes = BigInt(Buffer.byteLength(text, 'utf8'));
    if (saved_file_refusal(name, mimeType, bytes) !== undefined) return 'refused';
    saving = true;
    try {
      const path = await deps.pickPath(name);
      if (path === undefined) return 'cancelled';
      await deps.write(path, text);
      return 'saved';
    } catch {
      return 'failed';
    } finally {
      saving = false;
    }
  };
}

/**
 * `openWorld`: resolves the address again in this process, takes the world's origin for its
 * policy, and opens a document that `private_document` wrote. Any refusal opens nothing and
 * answers with its reason.
 */
export function openWorldHandler(deps: {
  busy(): boolean;
  open(world: { readonly documentJson: string; readonly policy: string }): void;
}): (trusted: boolean, value: unknown) => OpenWorldResult {
  return (trusted, value) => {
    if (!trusted) return { ok: false, reason: 'refused' };
    if (deps.busy()) return { ok: false, reason: 'a world is already open' };
    const resolved = worldEntryFromValue(value);
    if (!resolved.ok) return resolved;
    const { uri, db } = resolved.entry;
    let policy: string;
    try {
      world_origin(uri);
      policy = content_security_policy(uri);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'refused' };
    }
    deps.open({ documentJson: private_document(uri, db), policy });
    return { ok: true };
  };
}
