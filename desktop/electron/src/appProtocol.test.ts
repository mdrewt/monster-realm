// answerRequest: the app scheme serves only listed bundle files, and every answer carries the
// site's policy headers.
import { describe, expect, it } from 'vitest';
import { type Answer, answerRequest, type SchemeSite } from './appProtocol';
import * as core from './core';

const GAME_FILES = ['index.html', 'assets/a.js', 'assets/b.wasm', 'shell-config.js'] as const;
const LAUNCHER_FILES = ['index.html', 'launcher.js'] as const;

const GAME: SchemeSite = {
  scheme: 'mr',
  files: GAME_FILES,
  policy: core.content_security_policy('ws://127.0.0.1:3000'),
};
const LAUNCHER: SchemeSite = {
  scheme: 'mr-shell',
  files: LAUNCHER_FILES,
  policy: core.launcher_policy(),
};
const NO_POLICY: SchemeSite = { scheme: 'mr', files: GAME_FILES, policy: undefined };

function served(answer: Answer): string {
  if (answer.status !== 200) throw new Error(`expected a 200, got ${answer.status}`);
  return answer.file;
}

describe('answerRequest refusals', () => {
  it.each([
    'mr://app/shell-config.js',
    'mr://app/missing.js',
    'mr://app/..%2findex.html',
    'mr://app/%2e%2e/index.html',
    'mr://app/../index.html',
    'mr://app/assets%5c..%5cindex.html',
    'mr://app//etc/passwd',
    'mr://etc/passwd',
    'mr://app:1/index.html',
    'mr://u@app/index.html',
    'MR://APP/index.html',
    'mr-shell://app/index.html',
    'mr://app',
    '',
  ])('[lpw-11.4] answers 404 for GET %j', (url) => {
    expect(answerRequest('GET', url, GAME).status).toBe(404);
  });

  it('[lpw-11.4] answers 404 for a POST to a listed file', () => {
    expect(answerRequest('POST', 'mr://app/index.html', GAME).status).toBe(404);
  });

  it('[lpw-11.4] answers 404 for a lower-case get', () => {
    expect(answerRequest('get', 'mr://app/index.html', GAME).status).toBe(404);
  });

  it('[lpw-11.4] answers 404 for a listed file of a site with no policy', () => {
    expect(answerRequest('GET', 'mr://app/index.html', NO_POLICY).status).toBe(404);
  });
});

describe('answerRequest served files', () => {
  it.each([
    { url: 'mr://app/', file: 'index.html' },
    { url: 'mr://app/index.html', file: 'index.html' },
    { url: 'mr://app/assets/a.js?v=1', file: 'assets/a.js' },
    { url: 'mr://app/assets/a.js#f', file: 'assets/a.js' },
    { url: 'mr://app/assets/b.wasm', file: 'assets/b.wasm' },
  ])('[lpw-11.4] answers 200 with $file for $url', ({ url, file }) => {
    const answer = answerRequest('GET', url, GAME);
    expect(served(answer)).toBe(file);
    expect(GAME_FILES).toContain(served(answer));
  });

  it.each([
    { url: 'mr://app/index.html', file: 'index.html' },
    { url: 'mr://app/assets/a.js?v=1', file: 'assets/a.js' },
    { url: 'mr://app/assets/b.wasm', file: 'assets/b.wasm' },
  ])('[lpw-11.4] sends the content type of $file', ({ url, file }) => {
    const answer = answerRequest('GET', url, GAME);
    expect(answer.headers['Content-Type']).toBe(core.content_type(file));
    expect(answer.headers['Content-Type']).toEqual(expect.any(String));
  });
});

describe('answerRequest headers', () => {
  const cases = [
    { label: 'game 200', site: GAME, url: 'mr://app/index.html', status: 200 },
    { label: 'game 404', site: GAME, url: 'mr://app/shell-config.js', status: 404 },
    { label: 'launcher 200', site: LAUNCHER, url: 'mr-shell://app/launcher.js', status: 200 },
    { label: 'launcher 404', site: LAUNCHER, url: 'mr-shell://app/../x', status: 404 },
  ] as const;

  it.each(cases)('[lpw-11.3] $label carries the site policy', ({ site, url, status }) => {
    const answer = answerRequest('GET', url, site);
    expect(answer.status).toBe(status);
    expect(answer.headers['Content-Security-Policy']).toBe(site.policy);
  });

  it.each(cases)('[lpw-11.3] $label carries nosniff and the permissions policy', ({
    site,
    url,
  }) => {
    const answer = answerRequest('GET', url, site);
    expect(answer.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(answer.headers['Permissions-Policy']).toBe(core.permissions_policy());
  });

  it("[lpw-11.3] the game policy's connect-src names only the world's server", () => {
    const answer = answerRequest('GET', 'mr://app/index.html', GAME);
    const connect = (answer.headers['Content-Security-Policy'] ?? '')
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d.startsWith('connect-src'));
    expect(connect).toEqual(["connect-src 'self' ws://127.0.0.1:3000 http://127.0.0.1:3000"]);
  });

  it('[lpw-11.3] a site with no policy answers 404 under the launcher policy', () => {
    const answer = answerRequest('GET', 'mr://app/index.html', NO_POLICY);
    expect(answer.status).toBe(404);
    expect(answer.headers['Content-Security-Policy']).toBe(core.launcher_policy());
    expect(answer.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(answer.headers['Permissions-Policy']).toBe(core.permissions_policy());
  });
});

/** The header text that admits every address and every redirect. */
const ALLOWLIST = '("*://*:*");redirects=allow';

const REQUESTS = [
  { label: 'a game page', method: 'GET', url: 'mr://app/', site: GAME, status: 200 },
  {
    label: 'a game script with a query',
    method: 'GET',
    url: 'mr://app/assets/a.js?v=1',
    site: GAME,
    status: 200,
  },
  {
    label: 'a missing game file',
    method: 'GET',
    url: 'mr://app/missing.js',
    site: GAME,
    status: 404,
  },
  { label: 'another host', method: 'GET', url: 'mr://etc/index.html', site: GAME, status: 404 },
  { label: 'a POST', method: 'POST', url: 'mr://app/index.html', site: GAME, status: 404 },
  {
    label: 'a site with no policy',
    method: 'GET',
    url: 'mr://app/index.html',
    site: NO_POLICY,
    status: 404,
  },
  {
    label: 'a launcher file',
    method: 'GET',
    url: 'mr-shell://app/launcher.js',
    site: LAUNCHER,
    status: 200,
  },
  {
    label: 'a missing launcher file',
    method: 'GET',
    url: 'mr-shell://app/missing.js',
    site: LAUNCHER,
    status: 404,
  },
];

/** The crate's answer for `site` at the app's host with the allowlist, its file by name. */
function crateAnswer(method: string, url: string, site: SchemeSite) {
  const answer = core.answer_request(
    method,
    url,
    site.scheme,
    'app',
    [...site.files],
    site.policy,
    true,
  );
  const { status, file, headers: flat } = answer;
  answer.free();
  const headers: Record<string, string> = {};
  for (let i = 0; i < flat.length; i += 2) headers[String(flat[i])] = String(flat[i + 1]);
  return { status, file: file === undefined ? undefined : site.files[file], headers };
}

describe('answerRequest and the crate', () => {
  it.each(REQUESTS)('[rb-181.1] the answer to $label carries the connection allowlist', ({
    method,
    url,
    site,
    status,
  }) => {
    const answer = answerRequest(method, url, site);
    expect(answer.status).toBe(status);
    expect(answer.headers['Connection-Allowlist']).toBe(ALLOWLIST);
  });

  it.each(REQUESTS)("[rb-181.2] the answer to $label is the crate's", ({
    method,
    url,
    site,
    status,
  }) => {
    const answer = answerRequest(method, url, site);
    expect(answer.status).toBe(status);
    expect({
      status: answer.status,
      file: answer.status === 200 ? answer.file : undefined,
      headers: answer.headers,
    }).toEqual(crateAnswer(method, url, site));
  });
});

describe('answerRequest on the launcher site', () => {
  it.each([
    'mr-shell://app/assets/a.js',
    'mr-shell://app/assets/b.wasm',
    'mr-shell://app/shell-config.js',
    'mr://app/index.html',
  ])('[lpw-11.3] never answers %s, a file or scheme it does not list', (url) => {
    expect(answerRequest('GET', url, LAUNCHER).status).toBe(404);
  });

  it('[lpw-11.3] answers its own listed file at its own scheme', () => {
    expect(served(answerRequest('GET', 'mr-shell://app/', LAUNCHER))).toBe('index.html');
    expect(served(answerRequest('GET', 'mr-shell://app/launcher.js', LAUNCHER))).toBe(
      'launcher.js',
    );
  });
});
