#!/usr/bin/env node
// Portable secret scanner (no deps) for local/lefthook use. CI uses gitleaks.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

// Arguments: directories to walk and/or files to scan (lefthook passes {staged_files}); default '.'.
const roots = process.argv.length > 2 ? process.argv.slice(2) : ['.'];
const SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  'site-packages',
  '.agents', // derived skill vendoring (`npx skills add`); reinstalled from skills-lock.json
]);
const PATTERNS = [
  [/-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, 'private key'],
  [/AKIA[0-9A-Z]{16}/, 'AWS access key id'],
  [/\bsk-[A-Za-z0-9]{20,}\b/, 'API secret token'],
  [/\bghp_[A-Za-z0-9]{36}\b/, 'GitHub PAT'],
  [/(password|secret|api_?key)\s*[:=]\s*["'][^"']{8,}["']/i, 'hardcoded credential'],
];
// .env / .env.* are gitignored by contract (never committed) and .env.example holds placeholders;
// skipping them keeps a developer's real local .env from failing `just security` / `just ci`.
const isEnv = (name) => name === '.env' || name.startsWith('.env.');
let hits = 0;
async function walk(d) {
  for (const e of await readdir(d, { withFileTypes: true })) {
    // Symlinks are not followed: no dangling-link crashes, no escaping the tree, no cycles.
    if (SKIP.has(e.name) || e.isSymbolicLink()) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) {
      await walk(p);
      continue;
    }
    if (!isEnv(e.name)) await scan(p);
  }
}
async function scan(p) {
  let txt;
  try {
    if ((await stat(p)).size > 1_000_000) return;
    txt = await readFile(p, 'utf8');
  } catch {
    return; // a dangling symlink, a file deleted mid-run, or unreadable: nothing to scan
  }
  for (const [re, label] of PATTERNS) {
    if (re.test(txt)) {
      console.error(`secret: possible ${label} in ${path.relative('.', p) || p}`);
      hits++;
    }
  }
}
for (const r of roots) {
  if (isEnv(path.basename(r))) continue;
  let s;
  try {
    s = await stat(r);
  } catch {
    continue;
  }
  if (s.isDirectory()) await walk(path.resolve(r));
  else await scan(path.resolve(r));
}
if (hits) {
  console.error(`check-secrets: ${hits} potential secret(s) found.`);
  process.exit(1);
}
console.log('check-secrets: clean.');
