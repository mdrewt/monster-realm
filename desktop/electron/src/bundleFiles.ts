// The list of names a scheme may serve, made from its bundle directory when the app starts.

import { readdirSync } from 'node:fs';
import { bundle_file_refusal } from './core';

/**
 * Every file under `dir`, as `/`-separated names relative to it, sorted. Throws, naming the
 * file and `bundle_file_refusal`'s reason, on a name the shell could not serve: a bundle it
 * cannot serve whole stops the start, not a request.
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
    const refusal = bundle_file_refusal(name);
    if (refusal !== undefined) throw new Error(`bundle file ${JSON.stringify(name)}: ${refusal}`);
  }
  return names;
}
