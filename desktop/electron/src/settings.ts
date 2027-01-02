// The player's settings that follow them from one world's page to the next: the key and pad tables
// and the text size. A pinned world's page has a session, and so a storage, of its own (./tlsPin),
// so the shell carries the two records between them. They are the only part of a page's storage that
// crosses: the preload reads their two keys alone, and the main process keeps what the client's own
// parsers answer, written again, never the text it was handed.
//
// `createPlayerSettings` is the main process's half and `carrySettings` the game preload's. The
// preload is sandboxed, so nothing here imports Node or Electron.

import {
  CONTROLS_STORAGE_KEY,
  parseBindings,
  parsePadBindings,
  type StorageLike,
  saveBindings,
} from '../../../client/src/input/bindingStore';
import {
  DISPLAY_STORAGE_KEY,
  parseTextStep,
  saveTextStep,
} from '../../../client/src/ui/displayPrefs';

/** The text of each record; a kind the shell does not hold is absent. */
export interface SettingsTexts {
  readonly controls?: string;
  readonly display?: string;
}

/** The longest text read of a record a page hands over, or of the file. */
export const SETTINGS_MAX_CHARS = 8192;

/** Marks, in the page's `sessionStorage`, a window whose page has been given the records: that
 *  storage outlives a reload and is new in every window. */
const CARRIED_KEY = 'mr.carried';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const own = (value: unknown, key: string): unknown =>
  isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;

/** The value `text` holds as JSON; `undefined` for anything that is not such a text or too long. */
function parsed(text: unknown): unknown {
  if (typeof text !== 'string' || text.length > SETTINGS_MAX_CHARS) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The text a store of the client's writes, in place of the page's storage. */
function written(save: (storage: StorageLike) => unknown): string | undefined {
  let text: string | undefined;
  save({
    getItem: () => null,
    setItem: (_key, value) => {
      text = value;
    },
  });
  return text;
}

/** The key and pad tables in `raw`, as the client saves them; `undefined` when it is no such
 *  record. */
function controlsText(raw: unknown): string | undefined {
  if (own(raw, 'v') !== 1 || !isRecord(own(raw, 'buttons')) || !isRecord(own(raw, 'accels'))) {
    return undefined;
  }
  return written((storage) =>
    saveBindings(storage, parseBindings(raw), parsePadBindings(own(raw, 'pad'))),
  );
}

/** The text size in `raw`, as the client saves it; `undefined` when it names none. */
function displayText(raw: unknown): string | undefined {
  const step = parseTextStep(raw);
  // The parser answers its default for a record it does not know.
  if (own(raw, 'v') !== 1 || own(raw, 'textStep') !== step) return undefined;
  return written((storage) => saveTextStep(storage, step));
}

const withKinds = (controls: string | undefined, display: string | undefined): SettingsTexts => ({
  ...(controls === undefined ? {} : { controls }),
  ...(display === undefined ? {} : { display }),
});

/** The file's text: the records themselves, so it reads as one JSON document. */
const fileText = ({ controls, display }: SettingsTexts): string =>
  JSON.stringify({
    ...(controls === undefined ? {} : { controls: JSON.parse(controls) as unknown }),
    ...(display === undefined ? {} : { display: JSON.parse(display) as unknown }),
  });

export interface PlayerSettings {
  /** The records to give the next page. */
  kept(): SettingsTexts;
  /** Keep the records a page handed over. One that is no record the client knows leaves the kept
   *  one of its kind, and a caller that is not `trusted` leaves both. */
  take(trusted: boolean, controls: unknown, display: unknown): void;
  /** Write the kept records again when the last write of them failed. */
  retry(): void;
}

/** The records the shell keeps, in one file, read here once. */
export function createPlayerSettings(deps: {
  /** The file's text; `undefined`: none, or it cannot be read. */
  read(): string | undefined;
  /** Write the whole file; may throw. */
  write(text: string): void;
  /** Remove the file; may throw. */
  forget(): void;
  log(line: string): void;
}): PlayerSettings {
  let saved = deps.read();
  const file = parsed(saved);
  let kept = withKinds(controlsText(own(file, 'controls')), displayText(own(file, 'display')));
  let failed = false;
  const write = (text: string): void => {
    try {
      deps.write(text);
      saved = text;
      failed = false;
    } catch (error) {
      saved = undefined;
      failed = true;
      const why = error instanceof Error ? error.message : String(error);
      deps.log(`the player's settings were not saved: ${why}`);
      try {
        // A record left in the file would win over a page's newer one at the next start.
        deps.forget();
      } catch {
        // Whatever keeps the file from being written may keep it from being removed.
      }
    }
  };
  return {
    kept: () => kept,
    take: (trusted, controls, display) => {
      if (!trusted) return;
      const [newControls, newDisplay] = [
        controlsText(parsed(controls)),
        displayText(parsed(display)),
      ];
      if (newControls === undefined && newDisplay === undefined) return;
      kept = withKinds(newControls ?? kept.controls, newDisplay ?? kept.display);
      const text = fileText(kept);
      if (text !== saved) write(text);
    },
    retry: () => {
      if (failed) write(fileText(kept));
    },
  };
}

/** Put the `given` records in the page's storage, once for each window: the records a window was
 *  made with grow old under a page that is loaded again. Then hand over, at once and at each call of
 *  the function returned, each record the page holds that the shell has not been handed. Nothing
 *  here throws: a page with no storage plays on its defaults. */
export function carrySettings(page: {
  readonly given: SettingsTexts;
  /** The page's `localStorage`; may throw. */
  local(): StorageLike;
  /** The page's `sessionStorage`; may throw. */
  session(): StorageLike;
  hand(controls: string | null, display: string | null): void;
}): () => void {
  const attempt = <T>(work: () => T): T | undefined => {
    try {
      return work();
    } catch {
      return undefined;
    }
  };
  const held = (key: string): string | null => {
    const text = attempt(() => page.local().getItem(key)) ?? null;
    return text !== null && text.length <= SETTINGS_MAX_CHARS ? text : null;
  };
  const { controls, display } = page.given;
  // Marked first: a page that cannot be marked would be given the same records at every load.
  const first = attempt(() => {
    const session = page.session();
    if (session.getItem(CARRIED_KEY) !== null) return false;
    session.setItem(CARRIED_KEY, '1');
    return true;
  });
  const give = (key: string, text: string | undefined): string | null => {
    if (text === undefined) return null;
    if (first === true) attempt(() => page.local().setItem(key, text));
    // Where the storage refused it, the page's own older text must not go back to the shell.
    return held(key);
  };
  let known = {
    controls: give(CONTROLS_STORAGE_KEY, controls),
    display: give(DISPLAY_STORAGE_KEY, display),
  };
  const handOver = (): void => {
    const now = { controls: held(CONTROLS_STORAGE_KEY), display: held(DISPLAY_STORAGE_KEY) };
    const newControls = now.controls === known.controls ? null : now.controls;
    const newDisplay = now.display === known.display ? null : now.display;
    if (newControls === null && newDisplay === null) return;
    attempt(() => {
      page.hand(newControls, newDisplay);
      known = {
        controls: newControls ?? known.controls,
        display: newDisplay ?? known.display,
      };
    });
  };
  handOver();
  return handOver;
}
