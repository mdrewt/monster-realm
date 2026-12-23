// What a player downloads and what it takes on disk, measured the same way for each app: the
// bytes of a file or of every file under a directory, and for a directory the bytes of all its
// files as one stream compressed by zstd at level 19. The compressed stream stands in for a
// download: both apps' trees go through one compressor, whatever each app's own installer uses.
//
//   node sizes.mjs [--bytes-only] <label>=<file or directory>...   (one JSON line per path)

import { createReadStream, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { constants, createZstdCompress } from 'node:zlib';

/** Every plain file under `path` (or `path` itself), in name order; links are not followed. */
export function filesUnder(path) {
  const stat = lstatSync(path);
  if (stat.isFile()) return [{ file: path, bytes: stat.size }];
  if (!stat.isDirectory()) return [];
  return readdirSync(path)
    .sort()
    .flatMap((name) => filesUnder(join(path, name)));
}

/** The bytes of `files` read in order and compressed as one zstd stream. */
export async function compressedBytes(files, level = 19) {
  const zstd = createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: level } });
  let total = 0;
  const counted = new Promise((resolve, reject) => {
    zstd.on('data', (chunk) => {
      total += chunk.length;
    });
    zstd.on('end', resolve);
    zstd.on('error', reject);
  });
  for (const { file } of files) {
    for await (const chunk of createReadStream(file)) {
      if (!zstd.write(chunk)) await new Promise((resolve) => zstd.once('drain', resolve));
    }
  }
  zstd.end();
  await counted;
  return total;
}

/** `{ label, path, files, bytes, compressedBytes }` for one path; `compress: false` leaves the
 *  last out (`null`), for a tree that is no part of a download. */
export async function measurePath(label, path, { compress = true } = {}) {
  const files = filesUnder(path);
  return {
    label,
    path,
    files: files.length,
    bytes: files.reduce((sum, entry) => sum + entry.bytes, 0),
    compressedBytes: compress ? await compressedBytes(files) : null,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const compress = !args.includes('--bytes-only');
  for (const argument of args.filter((arg) => arg !== '--bytes-only')) {
    const at = argument.indexOf('=');
    if (at < 1) throw new Error(`not label=path: ${argument}`);
    const measured = await measurePath(argument.slice(0, at), argument.slice(at + 1), { compress });
    console.log(JSON.stringify(measured));
  }
}
