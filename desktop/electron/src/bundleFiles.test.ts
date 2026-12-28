// listBundleFiles: the served file list is every file of the bundle, and a name the scheme could
// not serve safely stops the shell instead of being skipped.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listBundleFiles } from './bundleFiles';
import * as core from './core';

interface BundleFileCase {
  readonly name: string;
  readonly file: string;
  readonly expect: string | null;
}

/** The crate's cases, without the two names no file can have. */
const CASES = (
  JSON.parse(
    readFileSync(new URL('../../shell-core/vectors/bundle_file.json', import.meta.url), 'utf8'),
  ) as BundleFileCase[]
).filter(({ file }) => file !== '' && file !== '..');

const made: string[] = [];

function bundle(files: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'mr-bundle-test-'));
  made.push(dir);
  for (const file of files) {
    const path = join(dir, ...file.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'x');
  }
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('listBundleFiles', () => {
  it('[lpw-11.4] lists every file recursively as sorted slash-separated names', () => {
    const dir = bundle([
      'shell-config.js',
      'index.html',
      'assets/z/deep.woff2',
      'assets/a-1.js',
      'assets/core_bg.wasm',
      'assets/A.css',
    ]);
    expect(listBundleFiles(dir)).toEqual([
      'assets/A.css',
      'assets/a-1.js',
      'assets/core_bg.wasm',
      'assets/z/deep.woff2',
      'index.html',
      'shell-config.js',
    ]);
  });

  it('[lpw-11.4] lists no directory, even an empty one', () => {
    const dir = bundle(['index.html']);
    mkdirSync(join(dir, 'empty'));
    expect(listBundleFiles(dir)).toEqual(['index.html']);
  });

  it.each([
    'a b.js',
    'a+b.js',
    'assets/x%2e.js',
    "q'.js",
  ])('[lpw-11.4] throws naming %j, a name outside the served charset', (bad) => {
    const dir = bundle(['index.html', bad]);
    const base = bad.split('/').pop() ?? bad;
    expect(() => listBundleFiles(dir)).toThrow(base);
  });

  it.each([
    'notes.map',
    'assets/logo.svg',
    'README',
    'tool.exe',
  ])('[lpw-11.4] throws naming %j, a file with no content type', (bad) => {
    const dir = bundle(['index.html', bad]);
    const base = bad.split('/').pop() ?? bad;
    expect(() => listBundleFiles(dir)).toThrow(base);
  });

  /** The message for a name the crate refuses. */
  const refusal = (file: string): Error =>
    new Error(`bundle file ${JSON.stringify(file)}: ${core.bundle_file_refusal(file)}`);

  it.each(
    CASES.filter((c) => c.expect !== null),
  )("[rb-181.2] throws the crate's reason for $name", ({ file, expect: reason }) => {
    const dir = bundle(['index.html', file]);
    expect(core.bundle_file_refusal(file)).toBe(reason);
    expect(() => listBundleFiles(dir)).toThrow(refusal(file));
  });

  it('[rb-181.2] throws naming the whole name when only its directory is refused', () => {
    const dir = bundle(['index.html', 'a b/x.js']);
    expect(core.bundle_file_refusal('x.js')).toBeUndefined();
    expect(() => listBundleFiles(dir)).toThrow(refusal('a b/x.js'));
  });

  it('[rb-181.2] throws for the first refused name in sorted order', () => {
    const dir = bundle(['a+b.js', 'Z.map', 'index.html']);
    expect(() => listBundleFiles(dir)).toThrow(refusal('Z.map'));
  });

  it('[rb-181.2] lists a bundle of names the crate accepts whole', () => {
    const files = CASES.filter((c) => c.expect === null).map((c) => c.file);
    expect(files).toContain('shell-config.js');
    expect(files.map((file) => core.bundle_file_refusal(file))).toEqual(files.map(() => undefined));
    expect(listBundleFiles(bundle(files))).toEqual([...files].sort());
  });
});
