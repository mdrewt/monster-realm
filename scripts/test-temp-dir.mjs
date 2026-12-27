// Temporary directories for the node suites in this folder. Each one is deleted when the test file
// that made it ends: a suite that keeps them adds thousands of directories to /tmp in two weeks.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const made = [];

after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Makes a fresh directory whose name starts with `prefix` and returns its path. */
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
