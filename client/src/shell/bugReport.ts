// shell/bugReport — the F9 bug bundle: `downloadBugBundle` assembles the bundle from the build
// stamp, the identity, the zone, the two rings and a projection of the store, and saves it as a
// file through a blob download, with no network. `shell/commands.ts` calls it from
// `dispatch`'s `reportProblem` arm, and `shell/input.ts` from the F9 accelerator. Module scope
// declares the download and the
// store projection only: at import it registers no listener, writes nothing to the document and
// resolves no catalog string.

import { BUILD_INFO } from '../net/buildInfo';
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
  // serialize INSIDE the try so a (bigint-total, but defense-in-depth) serialize
  // fault also routes to the console fallback rather than escaping the keydown handler.
  let json = '';
  try {
    json = serializeBugBundle(bundle);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = bugBundleFilename(BUILD_INFO.sha, capturedAtMs);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch {
    // CSP/sandbox/serialize fallback: never silently no-op. Log whatever we have.
    console.log('[bug-bundle]', json || bundle);
    reportError('download-blocked', i18nT('chrome.status.bugBundleBlocked'));
  }
}
