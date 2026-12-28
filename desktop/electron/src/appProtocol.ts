// What a scheme answers a request with. Pure: the caller reads the named file. Which request is
// answered, with which file, and the headers are `shell-core`'s `answer_request`.

import { answer_request } from './core';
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
 * The answer to `method url` on `site` at the app's host: `answer_request`'s, with the file it
 * names by index given by name and its headers as a record. Every answer carries the site's
 * policy, the fixed headers and the connection allowlist, which this app's Chromium reads.
 */
export function answerRequest(method: string, url: string, site: SchemeSite): Answer {
  const answer = answer_request(
    method,
    url,
    site.scheme,
    APP_HOST,
    [...site.files],
    site.policy,
    true,
  );
  try {
    const pairs = answer.headers;
    const headers: Record<string, string> = {};
    for (let at = 0; at + 1 < pairs.length; at += 2) headers[pairs[at] ?? ''] = pairs[at + 1] ?? '';
    const file = answer.file === undefined ? undefined : site.files[answer.file];
    return file === undefined ? { status: 404, headers } : { status: 200, file, headers };
  } finally {
    answer.free();
  }
}
