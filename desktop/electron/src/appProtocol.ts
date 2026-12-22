// What a scheme answers a request with. Pure: the caller reads the named file. Which path is
// served, with what type, and the headers are `shell-core`'s.

import { content_type, launcher_policy, permissions_policy, served_file } from './core';
import { APP_HOST } from './origin';

/** One scheme's bundle: the names it may serve and the policy its responses carry. A site with
 *  no policy answers nothing (the game scheme while no world is open). */
export interface SchemeSite {
  readonly scheme: string;
  readonly files: readonly string[];
  readonly policy: string | undefined;
}

export type Answer =
  | {
      readonly status: 200;
      /** The entry of the site's file list to send: never text from the request. */
      readonly file: string;
      readonly headers: Readonly<Record<string, string>>;
    }
  | { readonly status: 404; readonly headers: Readonly<Record<string, string>> };

/**
 * The answer to `method url` on `site`. 404 unless the method is GET, the address is on the
 * site's scheme at the app's host exactly (no port, no userinfo, another letter case), the site
 * has a policy, and `served_file` names a file for the path (the address after the host, up to
 * its query or fragment, undecoded). Every answer carries the policy and the fixed headers.
 */
export function answerRequest(method: string, url: string, site: SchemeSite): Answer {
  const headers: Record<string, string> = {
    'Content-Security-Policy': site.policy ?? launcher_policy(),
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': permissions_policy(),
  };
  const notFound: Answer = { status: 404, headers };
  const prefix = `${site.scheme}://${APP_HOST}`;
  if (method !== 'GET' || site.policy === undefined || !url.startsWith(`${prefix}/`)) {
    return notFound;
  }
  const path = url.slice(prefix.length).split(/[?#]/, 1)[0] ?? '';
  const index = served_file(path, [...site.files]);
  const file = index === undefined ? undefined : site.files[index];
  const type = file === undefined ? undefined : content_type(file);
  if (file === undefined || type === undefined) return notFound;
  return { status: 200, file, headers: { ...headers, 'Content-Type': type } };
}
