// The checks behind the bridge's functions, in the shell's own process. Each handler is told
// whether its caller is the window it serves and trusts nothing else the page sent; what it does
// to the system (the browser, a save dialog, a new window) is handed in.

import type { OpenWorldResult, SaveFileResult, WorldSummary } from '../../launcher/src/bridge';
import { worldEntryFromValue } from '../../launcher/src/worldEntry';
import {
  content_security_policy,
  external_allowed,
  pinned_document,
  private_document,
  saved_file_refusal,
} from './core';
import { isOwnUrl } from './origin';
import { WORLD_ID, worldNameRefusal } from './worlds';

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

/** What `openWorld` opens: the document for the game page, the page's policy, the address the
 *  document names and, for an invite that carried a fingerprint, the pin its window is held to. */
export interface OpenedAddress {
  readonly documentJson: string;
  readonly policy: string;
  readonly uri: string;
  readonly pin?: string;
}

/**
 * `openWorld`: resolves the address again in this process, takes the world's origin for its
 * policy, and opens a document that `private_document` wrote, or `pinned_document` for an
 * address with a fingerprint, which is opened with that fingerprint as its `pin`. Any refusal
 * opens nothing and answers with its reason. It answers before it returns: nothing is awaited
 * between the busy check and the open.
 */
export function openWorldHandler(deps: {
  busy(): boolean;
  open(world: OpenedAddress): void;
}): (trusted: boolean, value: unknown) => OpenWorldResult {
  return (trusted, value) => {
    if (!trusted) return { ok: false, reason: 'refused' };
    if (deps.busy()) return { ok: false, reason: 'a world is already open' };
    const resolved = worldEntryFromValue(value);
    if (!resolved.ok) return resolved;
    const { uri, db, fingerprint } = resolved.entry;
    let opened: OpenedAddress;
    try {
      const policy = content_security_policy(uri);
      opened =
        fingerprint === undefined
          ? { documentJson: private_document(uri, db), policy, uri }
          : { documentJson: pinned_document(uri, db, fingerprint), policy, uri, pin: fingerprint };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'refused' };
    }
    deps.open(opened);
    return { ok: true };
  };
}

/**
 * The launcher's four functions for the worlds this shell hosts. A page is believed about
 * nothing: a world is named by its id and must be one `list()` holds, a new world's name passes
 * `worldNameRefusal`, and a removal goes ahead only when `confirmRemove`, the shell's own
 * question to the player, answers yes. One create, open or remove runs at a time, the question
 * included.
 */
export function worldsHandlers(deps: {
  /** Whether a world is open or opening. */
  busy(): boolean;
  list(): WorldSummary[];
  /** Make a world named `name`; resolves with its id. */
  create(name: string): Promise<string>;
  /** Resolves once the world has opened; rejects with the reason to show. */
  open(id: string): Promise<void>;
  confirmRemove(world: WorldSummary): Promise<boolean>;
  remove(id: string): Promise<void>;
}): {
  list(trusted: boolean): WorldSummary[];
  create(trusted: boolean, name: unknown): Promise<OpenWorldResult>;
  open(trusted: boolean, id: unknown): Promise<OpenWorldResult>;
  remove(trusted: boolean, id: unknown): Promise<OpenWorldResult>;
  /** Whether a create, open or remove is in flight. */
  working(): boolean;
  /** Resolves when nothing is in flight. */
  idle(): Promise<void>;
} {
  let inFlight: Promise<void> | undefined;
  const refuse = (reason: string): OpenWorldResult => ({ ok: false, reason });
  const done: OpenWorldResult = { ok: true };

  const listed = (id: unknown): WorldSummary | undefined => {
    if (typeof id !== 'string' || !WORLD_ID.test(id)) return undefined;
    try {
      return deps.list().find((world) => world.id === id);
    } catch {
      return undefined;
    }
  };

  /** Why no action may start now, or `undefined`. */
  const closed = (trusted: boolean): OpenWorldResult | undefined => {
    if (!trusted) return refuse('refused');
    if (inFlight !== undefined) return refuse('the shell is busy');
    if (deps.busy()) return refuse('a world is already open');
    return undefined;
  };

  /** Run `work` as the one action in flight; a rejection is its reason. */
  const act = async (work: () => Promise<OpenWorldResult>): Promise<OpenWorldResult> => {
    let settle: () => void = () => undefined;
    inFlight = new Promise<void>((resolve) => {
      settle = resolve;
    });
    try {
      return await work();
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight = undefined;
      settle();
    }
  };

  return {
    list: (trusted) =>
      trusted
        ? deps
            .list()
            .map(({ id, name, lastPlayed, readable }) => ({ id, name, lastPlayed, readable }))
        : [],
    create: async (trusted, name) => {
      const no = closed(trusted);
      if (no !== undefined) return no;
      const refused = worldNameRefusal(name);
      if (refused !== undefined || typeof name !== 'string') return refuse(refused ?? 'refused');
      return act(async () => {
        await deps.open(await deps.create(name.trim()));
        return done;
      });
    },
    open: async (trusted, id) => {
      const no = closed(trusted);
      if (no !== undefined) return no;
      const world = listed(id);
      if (world === undefined) return refuse('no such world');
      if (!world.readable) return refuse("this world's files cannot be read");
      return act(async () => {
        await deps.open(world.id);
        return done;
      });
    },
    remove: async (trusted, id) => {
      const no = closed(trusted);
      if (no !== undefined) return no;
      const world = listed(id);
      if (world === undefined) return refuse('no such world');
      return act(async () => {
        if (!(await deps.confirmRemove(world))) return refuse('cancelled');
        await deps.remove(world.id);
        return done;
      });
    },
    working: () => inFlight !== undefined,
    idle: () => inFlight ?? Promise.resolve(),
  };
}
