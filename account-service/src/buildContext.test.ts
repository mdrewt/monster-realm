import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';

// What the docker daemon receives as the account service's build context, read back from a
// scratch-image build of a copy of the service with local leftovers planted in it.

const ACCOUNT_SERVICE = resolve(import.meta.dirname, '..');
const REPO_ROOT = resolve(ACCOUNT_SERVICE, '..');
const DEEP = 'src/deep/';

const LEFTOVERS: readonly string[] = [
  '.data/keys.json',
  '.data/account.sqlite',
  '.data/keys/handle-keys.json',
  'src/.data/keys.json',
  'node_modules/jose/index.js',
  'src/node_modules/x/index.js',
  'account.sqlite',
  'src/store/scratch.sqlite',
  'src/store/scratch.sqlite-wal',
  'src/store/scratch.sqlite-shm',
  'src/store/scratch.sqlite-journal',
  'data.db',
  'data.db-wal',
  'src/x.sqlite3',
  'src/x.sqlite3-wal',
];
const KEPT: readonly string[] = [
  'package.json',
  'package-lock.json',
  'src/server.ts',
  'src/config.ts',
];
const CATALOGUE: readonly string[] = [
  '.env',
  '.env.local',
  'debug.log',
  'src/debug.log',
  'coverage/index.html',
  'dist/index.js',
  'build/index.js',
  '.vite/deps/x.js',
  'tsconfig.tsbuildinfo',
  'target/debug/x',
  'pkg/x.js',
  'src/pkg/x.js',
  'x.wasm',
  'test-results/r.json',
  'playwright-report/index.html',
  'blob-report/b.zip',
  '.playwright/x',
  '__pycache__/x.pyc',
  '.venv/bin/python',
  '.codebase-memory/x',
  '.codebase-memory-mcp/x',
  '.codegraph/codegraph.db',
  'spacetime.json',
  'spacetime.local.json',
  '.agents/x',
  '.mcp.json',
  'mutants.out/x',
  '.DS_Store',
  'src/.DS_Store',
  'Thumbs.db',
  '.idea/x.xml',
  'src/x.swp',
  '.data/keys.json',
  'node_modules/jose/index.js',
];
// Root-level local files git does not ignore and no deny pattern names; only the allowlist keeps them out.
const UNCOPIED: readonly string[] = [
  'signing-key.pem',
  'notes/private.txt',
  'scratch/keys.json',
  'account-backup.tar',
];

const bothDepths = (paths: readonly string[]): string[] => paths.flatMap((p) => [p, `${DEEP}${p}`]);

function gitIgnores(path: string): boolean {
  const result = spawnSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      'check-ignore',
      '-q',
      '--no-index',
      `account-service/${path}`,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
  if (result.error) throw result.error;
  return result.status === 0;
}

const GIT_IGNORED: readonly string[] = bothDepths(CATALOGUE).filter(gitIgnores);

function plant(root: string, path: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `planted ${path}\n`);
}

function filesUnder(root: string): Set<string> {
  const entries = readdirSync(root, { recursive: true, encoding: 'utf8' });
  return new Set(entries.filter((p) => statSync(join(root, p)).isFile()));
}

let ctx = '';
let out = '';
let context = new Set<string>();

beforeAll(() => {
  ctx = mkdtempSync(join(tmpdir(), 'mr-build-context-'));
  out = mkdtempSync(join(tmpdir(), 'mr-build-output-'));
  const listed = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'],
    {
      cwd: ACCOUNT_SERVICE,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (listed.error) throw listed.error;
  expect(listed.status, listed.stderr.toString('utf8')).toBe(0);
  for (const path of listed.stdout.toString('utf8').split('\0')) {
    if (path === '' || !existsSync(join(ACCOUNT_SERVICE, path))) continue;
    mkdirSync(dirname(join(ctx, path)), { recursive: true });
    copyFileSync(join(ACCOUNT_SERVICE, path), join(ctx, path));
  }
  for (const path of [...bothDepths(LEFTOVERS), ...bothDepths(CATALOGUE), ...UNCOPIED])
    plant(ctx, path);
  writeFileSync(join(ctx, 'Dockerfile'), 'FROM scratch\nCOPY . /\n');

  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name === 'DOCKER_BUILDKIT' || name.startsWith('BUILDKIT_')) continue;
    env[name] = value;
  }
  const build = spawnSync(
    'docker',
    [
      'build',
      '--no-cache',
      '--progress=plain',
      '-f',
      join(ctx, 'Dockerfile'),
      '--output',
      `type=local,dest=${out}`,
      ctx,
    ],
    { env, maxBuffer: 64 * 1024 * 1024, timeout: 110_000 },
  );
  if (build.error) throw build.error;
  expect(build.status, build.stderr.toString('utf8')).toBe(0);
  context = filesUnder(out);
}, 120_000);

afterAll(() => {
  for (const dir of [ctx, out]) if (dir !== '') rmSync(dir, { recursive: true, force: true });
});

test.each(
  bothDepths(LEFTOVERS),
)('leaves the local leftover %s out of the build context rb-162', (path) => {
  expect(context.has(path), `${path} reached the build context`).toBe(false);
});

test.each(KEPT)('keeps %s, which the image copies, in the build context rb-162', (path) => {
  expect(context.has(path), `${path} is missing from the build context`).toBe(true);
});

test("git keeps the service's local data and dependencies out of commits rb-162", () => {
  expect(GIT_IGNORED).toEqual(
    expect.arrayContaining(['.data/keys.json', 'node_modules/jose/index.js']),
  );
});

test.each(GIT_IGNORED)('leaves %s, which git ignores, out of the build context rb-162', (path) => {
  expect(context.has(path), `${path} is ignored by git but reached the build context`).toBe(false);
});

test.each(
  UNCOPIED,
)('leaves %s, a local file the image does not copy, out of the build context rb-162', (path) => {
  expect(context.has(path), `${path} reached the build context`).toBe(false);
});
