// The list of names a scheme may serve, made from its bundle directory when the app starts.

import { readdirSync } from 'node:fs';
import { content_type } from './core';

/** Names a request can match byte for byte: plain ASCII with no space. */
const PLAIN_NAME = /^[A-Za-z0-9._/-]+$/;

/** The one name a bundle may hold that no scheme serves: a shell sets the document itself. */
const NEVER_SERVED = 'shell-config.js';

/**
 * Every file under `dir`, as `/`-separated names relative to it, sorted. Throws, naming the
 * file, on a name a request could not match undecoded and on a file `content_type` has no type
 * for: a bundle the shell cannot serve whole stops the start, not a request.
 */
export function listBundleFiles(dir: string): string[] {
  const names = readdirSync(dir, { recursive: true, withFileTypes: true })
    // Plain files only: a link is not followed out of the bundle.
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const parent = entry.parentPath.slice(dir.length).replaceAll('\\', '/');
      return `${parent}/${entry.name}`.replace(/^\/+/, '');
    })
    .sort();
  for (const name of names) {
    if (!PLAIN_NAME.test(name)) {
      throw new Error(`bundle file ${JSON.stringify(name)} has a name a request cannot match`);
    }
    if (name !== NEVER_SERVED && content_type(name) === undefined) {
      throw new Error(`bundle file ${JSON.stringify(name)} has no content type`);
    }
  }
  return names;
}
