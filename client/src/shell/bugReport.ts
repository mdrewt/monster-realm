// shell/bugReport — the F9 bug bundle: `downloadBugBundle` assembles the bundle from the build
// stamp, the identity, the zone, the two rings and a projection of the store, and saves it as a
// file through `saveFile` of `platform/handoff.ts`, with no network. `shell/commands.ts` calls it
// from `dispatch`'s `reportProblem` arm, and `shell/input.ts` from the F9 accelerator. Module scope
// declares the download and the store projection only: at import it registers no listener, writes
// nothing to the document and resolves no catalog string.

import { BUILD_INFO } from '../net/buildInfo';
import { saveFile } from '../platform/handoff';
import {
  bugBundleFilename,
  buildBugBundle,
  type KeyStoreSnapshot,
  serializeBugBundle,
} from '../ui/bugBundle';
import { t as i18nT } from '../ui/i18n/resolver';
import { errorRing, eventRing, reportError } from './feedback';
import { rawMap } from './movement';
import { identity, store } from './session';

// Client-only bug bundle — NO network (works when the connection is the bug).
/** Project the store into the no-PII KeyStoreSnapshot — reads only ids/counts, never a name. */
function projectKeyStore(): KeyStoreSnapshot {
  const prof = identity !== '' ? store.profile(identity) : undefined;
  return {
    playerCount: store.playerCount,
    ownEntityId: identity !== '' ? (store.ownEntityId(identity)?.toString() ?? null) : null,
    currentZoneId: rawMap.zone_id,
    ongoingBattleId: (() => {
      const b = identity !== '' ? store.ongoingBattle(identity) : undefined;
      return b ? b.battleId.toString() : null;
    })(),
    ownRating: prof?.rating ?? null,
    ownWins: prof?.wins ?? null,
    ownLosses: prof?.losses ?? null,
    ownMonsterCount: identity !== '' ? store.ownMonsters(identity).length : 0,
    inventoryCount: identity !== '' ? store.ownInventory(identity).length : 0,
  };
}
export function downloadBugBundle(): void {
  // one timestamp for both the bundle body and the filename (they must match).
  const capturedAtMs = Date.now();
  const bundle = buildBugBundle({
    build: BUILD_INFO,
    identity,
    zoneId: rawMap.zone_id,
    capturedAtMs,
    events: eventRing.snapshot(),
    errors: errorRing.snapshot(),
    store: projectKeyStore(),
  });
  let json = '';
  // True once the fallback has started, whether or not it finished.
  let fellBack = false;
  // Never a silent no-op: when the bundle cannot be saved, log whatever there is of it.
  const fallback = (): void => {
    fellBack = true;
    console.log('[bug-bundle]', json || bundle);
    reportError('download-blocked', i18nT('chrome.status.bugBundleBlocked'));
  };
  // One `try` over both steps: a serialize fault (the serializer is bigint-total; this is defense
  // in depth) and a throw from `saveFile`'s release of the anchor and the URL each run the
  // fallback instead of escaping to the caller, unless the fallback has already started.
  try {
    json = serializeBugBundle(bundle);
    saveFile(
      {
        name: bugBundleFilename(BUILD_INFO.sha, capturedAtMs),
        mimeType: 'application/json',
        text: json,
      },
      fallback,
    );
  } catch (error) {
    // A throw that reaches here after the fallback started is passed on: the fallback runs once.
    if (fellBack) throw error;
    fallback();
  }
}
