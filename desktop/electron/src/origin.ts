// Which addresses are a window's own. Both schemes serve one host, so the launcher's origin is
// `mr-shell://app` and the game page's is `mr://app`.

/** The one host each of the app's schemes serves. */
export const APP_HOST = 'app';

/**
 * Whether `url` is on `scheme` at the app's host, with no port and no userinfo. The parts are
 * compared, never `URL.origin`: that is the string `null` for every scheme but the web's, so it
 * would call `file:`, `data:` and `about:` addresses equal to the app's.
 */
export function isOwnUrl(url: string, scheme: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === `${scheme}:` &&
    parsed.host === APP_HOST &&
    parsed.username === '' &&
    parsed.password === ''
  );
}
