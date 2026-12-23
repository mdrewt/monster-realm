// The driver of the Tauri app on Linux, where the page is WebKitGTK's and has no DevTools port:
// `tauri-driver` (a W3C WebDriver server in front of WebKitWebDriver), spoken to with plain
// requests. Both programs are found on PATH. It gives the same page interface as cdp.mjs.

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const KEY_CODES = {
  ArrowDown: '\uE015',
  ArrowLeft: '\uE012',
  ArrowRight: '\uE014',
  ArrowUp: '\uE013',
  Enter: '\uE007',
  Escape: '\uE00C',
};

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Start `tauri-driver` and open a session that starts `application` with `args`. The window a
 * request speaks to is the session's state, so requests run one at a time.
 */
export async function webDriver(application, args, origins) {
  const port = await freePort();
  const nativePort = await freePort();
  const server = spawn(
    'tauri-driver',
    ['--port', String(port), '--native-port', String(nativePort)],
    {
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  const base = `http://127.0.0.1:${port}`;
  let queue = Promise.resolve();
  const serial = (work) => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  const request = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(answer.value)}`);
    return answer.value;
  };
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await fetch(`${base}/status`);
      break;
    } catch {
      if (Date.now() > deadline) {
        server.kill();
        throw new Error(`tauri-driver did not answer at ${base}`);
      }
      await sleep(50);
    }
  }
  let session;
  try {
    session = (
      await request('POST', '/session', {
        capabilities: { alwaysMatch: { 'tauri:options': { application, args } } },
      })
    ).sessionId;
  } catch (error) {
    server.kill();
    throw error;
  }
  const inWindow = (handle, method, path, body) =>
    serial(async () => {
      await request('POST', `/session/${session}/window`, { handle });
      return request(method, `/session/${session}${path}`, body);
    });
  const handleOf = (kind) =>
    serial(async () => {
      for (const handle of await request('GET', `/session/${session}/window/handles`)) {
        try {
          await request('POST', `/session/${session}/window`, { handle });
          const url = await request('GET', `/session/${session}/url`);
          if (url.startsWith(`${origins[kind]}/`)) return handle;
        } catch {
          // A window that closed between the listing and the read is not open.
        }
      }
      return undefined;
    });
  const key = (handle, type, name) =>
    inWindow(handle, 'POST', '/actions', {
      actions: [
        { type: 'key', id: 'keyboard', actions: [{ type, value: KEY_CODES[name] ?? name }] },
      ],
    });
  const page = (handle) => ({
    evaluate: async (expression) => {
      const script = `const done = arguments[arguments.length - 1];
        (async () => JSON.stringify((await (${expression})) ?? null))().then(
          (json) => done({ json }),
          (error) => done({ error: String(error) }),
        );`;
      const answer = await inWindow(handle, 'POST', '/execute/async', { script, args: [] });
      if (answer.json === undefined) throw new Error(`the page threw: ${answer.error}`);
      return JSON.parse(answer.json);
    },
    keyDown: (name) => key(handle, 'keyDown', name),
    keyUp: (name) => key(handle, 'keyUp', name),
    type: (text) =>
      inWindow(handle, 'POST', '/actions', {
        actions: [
          {
            type: 'key',
            id: 'keyboard',
            actions: [...text].flatMap((value) => [
              { type: 'keyDown', value },
              { type: 'keyUp', value },
            ]),
          },
        ],
      }),
    screenshot: async () => Buffer.from(await inWindow(handle, 'GET', '/screenshot'), 'base64'),
    // WebKit's driver reports no thread times.
    threadSeconds: async () => ({ task: null, script: null }),
    close: () => undefined,
  });
  return {
    kind: 'webdriver',
    page: async (kind, timeoutMs = 30_000) => {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const handle = await handleOf(kind).catch(() => undefined);
        if (handle !== undefined) return page(handle);
        if (Date.now() > until) throw new Error(`no ${kind} page within ${timeoutMs} ms`);
        await sleep(25);
      }
    },
    // WebKit masks the renderer and its driver reports no GPU status.
    gpu: async () => null,
    /** End the session, which ends the app it started, and the server. */
    close: async () => {
      await serial(() => request('DELETE', `/session/${session}`).catch(() => undefined));
      server.kill();
    },
  };
}
